# try-with-resources

Your Java service imports a supplier’s price file every minute. Each import opens a reader, takes the first line as the header, and closes the reader. That works until an empty file makes the validation code throw before it reaches `close()`.

You move `close()` into a `finally` block, which runs when execution leaves the protected code. The reader now gets a close attempt on failure. But if validation and `close()` both throw, the close failure can replace the validation failure. The incident log no longer tells you why the import stopped.

What you want is an ownership rule: the import method opens the reader, so the import method closes it. You also want a failure rule: when two things go wrong, keep the first failure and record the second without letting it replace the first.

Java gives you both rules in a single statement. Declare the reader where you enter the work, use it inside the block, and let the compiler arrange cleanup when you leave. The same rule applies when you return early or when opening a later resource fails.

**Try-with-resources is a Java statement that calls `close()` on each non-null resource whose initialization completed, in reverse initialization order. If a throwable is already propagating, it attempts to attach each later cleanup failure to the pending throwable as a suppressed exception.**

## The Ownership Rule

A resource is an object that represents something you must release explicitly, such as an open file. A file reader can occupy a file descriptor, an operating-system handle to the open file. Dropping the Java reference does not give you a predictable time at which that handle is released.

The contract for use in a resource declaration is `AutoCloseable`, an interface in `java.lang` with a `close()` method. `Closeable`, in `java.io`, extends it and narrows the checked exception from `Exception` to `IOException`. A checked exception is one the compiler requires you to catch or declare. What the compiler requires here depends on the resource’s declared type: a `BufferedReader` has a more specific close contract than an `AutoCloseable` reference to that same object.

Ownership is the obligation to close a resource. If your method opens a reader and returns a string, it owns the reader and can close it before returning. If your method accepts a reader from its caller, it ordinarily borrows it: it may read, but should not close it unless the API explicitly transfers ownership. The compiler checks the type, not the ownership agreement.

```mermaid
flowchart TD
    A["Method needs a reader"] --> B["Method opens it"]
    A --> C["Caller supplies it"]
    B --> D["Method closes it"]
    C --> E["Caller keeps ownership"]
```
1. **Method needs a reader** describes the work; it does not say who is responsible for releasing the file.
2. If **Method opens it**, the method owns the reader unless it explicitly hands that ownership to someone else.
3. **Method closes it** keeps acquisition and cleanup in the same scope. The method can return the data without returning an open file.
4. If **Caller supplies it**, the method is borrowing the reader in this design. It uses the reader without taking over its lifetime.
5. **Caller keeps ownership** means the caller arranges cleanup at the end of its own work, which may involve more than one method call.

Here is the original bug in a small form. The return path is tidy, but the close call is reachable only if both reading and validation succeed.

```java
package com.example.imports;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class ManualHeaderReader {

    public static String readHeader(Path source) throws IOException {
        BufferedReader reader = Files.newBufferedReader(source);
        String header = reader.readLine();
        if (header == null) {
            throw new IOException("Missing header: " + source);
        }
        reader.close(); // Not reached if reading or validation throws.
        return header;
    }
}
```

`Files.newBufferedReader(Path)` opens a buffered reader using UTF-8. A buffered reader holds characters in memory so reads need not request input one character at a time. `readLine()` returns `null` at the end of input if it has no characters to return. The validation error is intentional; the leaked reader is not.

One empty file in a unit test may not make the leak obvious. In a service that repeatedly rejects malformed files, the same path can leave many descriptors open. If the process reaches its descriptor limit, unrelated work that needs another file or socket can start failing. That is why cleanup belongs on failure paths as much as on the success path.

**Key points**
- `AutoCloseable` makes an object eligible for try-with-resources; it does not say who owns it.
- Put the cleanup boundary where ownership ends, not wherever the resource happens to be used.
- A close call after the work does not cover failures during the work.

## Write the Lifetime in Code

Declare the owned reader in the parentheses after `try`. The initializer opens the file; the block consumes it. The `return` computes the value to send back, but the caller receives it only if cleanup completes normally. If `close()` throws and no earlier exception is propagating, the method throws instead of returning the header.

```java
package com.example.imports;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class ScopedHeaderReader {

    public static String readHeader(Path source) throws IOException {
        try (BufferedReader reader = Files.newBufferedReader(source)) {
            String header = reader.readLine();
            if (header == null) {
                throw new IOException("Missing header: " + source);
            }
            return header; // Cleanup runs before the caller receives this value.
        }
    }
}
```

When you own several resources, list them in acquisition order, separated by semicolons. Java initializes them left to right and closes them right to left. That makes it natural to declare a resource before another one that depends on it: the dependent object gets its close attempt while the underlying object is still available.

This example copies text between two distinct files. The first declaration opens the input; the second opens the output. The writer may hold text in memory until it flushes, which means passing data to `write()` does not guarantee that every write to the file has already happened.

```java
package com.example.imports;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class TextFileCopy {

    public static void copy(Path source, Path target) throws IOException {
        try (BufferedReader reader = Files.newBufferedReader(source);
             BufferedWriter writer = Files.newBufferedWriter(target)) {
            reader.transferTo(writer); // Neither stream is closed by transferTo.
        }
    }
}
```

This is a text copy, not a byte-for-byte replacement protocol. Without explicit open options, `Files.newBufferedWriter(Path)` creates the target if necessary and truncates it if it already exists. If the two paths identify the same file, opening the writer can erase the input before you read it. If a write or close fails, the target can be incomplete. Try-with-resources manages lifetimes, not file replacement.

```mermaid
flowchart TD
    A["Open reader"] -->|"Reader opened"| B["Open writer"]
    A -->|"Reader open throws"| F["Propagate open failure"]
    B -->|"Writer acquired"| C["Copy text"]
    B -->|"Writer open throws"| E["Close reader"]
    C --> D["Close writer"]
    D --> E
```
1. **Open reader** acquires the input first. If it fails, Java never reaches **Open writer** and has no reader to close.
2. **Open writer** runs only after the reader initializer succeeds. The **Writer acquired** branch enters **Copy text** with both resources available.
3. The **Writer open throws** branch skips **Copy text** and goes straight to **Close reader**. No value was successfully acquired for the writer declaration.
4. **Copy text** moves characters from the reader to the writer. Whether the copy succeeds or throws, Java continues to **Close writer**, which attempts to finish the writer’s buffered output and release it.
5. **Close writer** is followed by **Close reader**, even if the writer close throws. An earlier failure is not a reason to skip the remaining cleanup.

You can also use an existing local variable in the header, as in `try (reader)`. It must be definitely assigned at that point, meaning the compiler can prove it already has a value, and it must be `final` or *effectively final*, meaning it is never reassigned after initialization. This moves the cleanup into the statement without moving the acquisition into it. It does not transfer ownership by itself. Prefer a declaration in the header when you can: there is no gap between opening the resource and entering its cleanup boundary.

**Key points**
- A pending `return` does not bypass cleanup, and a close failure can replace a successful return.
- Initializers run left to right; close calls run right to left.
- `try (reader)` schedules cleanup for an existing reference; use it only when you own that reference’s resource.

## Under the Hood

The Java compiler translates try-with-resources into ordinary control flow. There is no JVM instruction for the statement and no runtime service that scans your method for open resources. The resulting bytecode, the instructions in the class file, includes ordinary method calls and exception handlers. An exception handler is a bytecode target the JVM can jump to when an instruction in a specified range throws.

Consider one resource first. The initializer runs before that resource’s protected body. If it throws, no value has been assigned to the resource variable and this statement cannot close that resource. If it succeeds, the generated method has a local slot for the reference. No registration with a global cleanup list is needed.

The protected body runs next. If it throws, the generated control flow retains the thrown `Throwable` as the pending primary exception while cleanup runs. Java uses `Throwable` here, not just `Exception`, so the rule applies to an `Error` as well. If the body completes normally or exits with a pending `return`, there is no primary exception at that point. A `return` is abrupt completion, but it is not a thrown exception.

On exit, the generated code checks whether the resource reference is non-null. If it is, it invokes the resource’s `close()` method through its declared method contract, with the actual implementation chosen for the object at runtime. For the header reader, the implementation being called is `BufferedReader.close()`. The language cannot release the file on its own; the reader and the I/O objects it wraps do that work.

If `close()` throws while a primary exception is already propagating, the generated handler invokes `Throwable.addSuppressed(...)` on the primary exception. A suppressed exception is an additional failure recorded on another throwable without replacing it. It is not the *cause*, which is the failure that explains why an exception was raised. `getSuppressed()` returns the recorded secondary failures as an array. Standard stack trace printing shows them under `Suppressed:`.

```mermaid
sequenceDiagram
    participant C as Caller
    participant M as Method
    participant F as Factory
    participant R as Resource
    participant P as Primary throwable
    M->>F: Open resource
    F-->>M: Return live resource
    M->>R: Run body operation
    R-->>M: Throw body failure
    M->>R: Call close
    R-->>M: Throw close failure
    M->>P: Call addSuppressed with close throwable
    alt Distinct throwables
        P-->>M: Return after recording only if suppression is enabled
        M-->>C: Propagate primary throwable
    else Same throwable instance
        P-->>M: Throw IllegalArgumentException
        M-->>C: Propagate IllegalArgumentException
    end
```
1. **Method** calls **Factory** to open the resource. This is the initializer in the resource header.
2. **Factory** returns a live **Resource** to **Method**, so there is now a reference to close.
3. **Method** runs a body operation on **Resource**, such as reading a line.
4. **Resource** throws from the body operation. **Method** retains that throwable as the pending **Primary throwable** while cleanup runs.
5. **Method** calls `close()` on **Resource**. The body failure does not skip this call.
6. **Resource** also throws from `close()`. The generated cleanup handler catches that throwable.
7. **Method** calls `addSuppressed(...)` on **Primary throwable**. A distinct close throwable is recorded only if suppression is enabled. Passing the same instance throws `IllegalArgumentException`, even if suppression is disabled.
8. With no intervening handler, **Method** propagates the original throwable to **Caller** if `addSuppressed(...)` returns normally. In the self-suppression case, it propagates `IllegalArgumentException` instead.

For multiple declarations, the cleanup behaves like nested try-with-resources statements. The first resource surrounds everything that follows, including the second initializer. This explains two cases that can otherwise seem unrelated. If the second initializer throws, the first resource’s cleanup runs with the initialization failure as primary. If the body succeeds but closing the second resource throws, that close failure is primary by the time cleanup of the first resource begins.

The call to `close()` happens on the thread that is leaving the statement. After the applicable close attempts, an attached `catch` runs only if the outgoing throwable matches it. An attached `finally` runs as control leaves the statement, after cleanup and any matching `catch`. The compiler builds the instructions and handler entries at compile time. Resource objects, the active method’s local variables, and any suppressed exception records belong to an execution of those instructions. There is no cleanup worker that will take over if `close()` stalls.

A conventional `finally` block does not automatically implement the failure rule. In `FinallyMasksFailure`, the exception from `finally` replaces the pending exception from the body. `SuppressionDemo` uses try-with-resources and closes two small test resources whose only purpose is to make the failure order repeatable. Save the block as `SuppressionDemo.java`; the second top-level class is package-private.

```java
package com.example.imports;

import java.io.Closeable;
import java.io.IOException;

public final class SuppressionDemo {

    public static void main(String[] args) {
        try (FailingClose reader = new FailingClose("reader");
             FailingClose writer = new FailingClose("writer")) {
            throw new IOException("parse failed");
        } catch (IOException primary) {
            System.out.println("primary: " + primary.getMessage());
            for (Throwable secondary : primary.getSuppressed()) {
                System.out.println("suppressed: " + secondary.getMessage());
            }
        }
    }

    private record FailingClose(String name) implements Closeable {

        @Override
        public void close() throws IOException {
            throw new IOException("close " + name);
        }
    }
}

final class FinallyMasksFailure {

    static void run(Closeable resource) throws IOException {
        try {
            throw new IOException("parse failed");
        } finally {
            resource.close(); // A throw here replaces the pending parse failure.
        }
    }
}
```

### See It Yourself

From the source root, run these commands with the Java 25 JDK and the file at `com/example/imports/SuppressionDemo.java`. `javac` compiles the source, `java` runs the demonstration, and `javap` disassembles the resulting class file. The `-c` option displays bytecode and `-p` includes private members.

```bash
javac -d out com/example/imports/SuppressionDemo.java
java -cp out com.example.imports.SuppressionDemo
javap -classpath out -c -p com.example.imports.SuppressionDemo
```

```text
primary: parse failed
suppressed: close writer
suppressed: close reader
```

In the disassembly of `main`, find `close`, `Throwable.addSuppressed`, and the `Exception table`. The instructions and handler ranges show why there is one outgoing parse failure and why the two close failures appear in that order. To see the opposite case, replace the throw in the body with a normal operation and run it again: `close writer` becomes primary and `close reader` remains suppressed.

**Key points**
- The compiler emits ordinary calls and exception handlers; the JVM does not schedule a separate cleanup task.
- When an exception is already propagating, later close failures normally attach to it instead of replacing it.
- Nested cleanup explains both reverse close order and cleanup when a later initializer fails.
- A `catch` attached to the statement observes the failure after cleanup has run.

## Production Failure Modes

Treat `close()` as part of the operation, not as bookkeeping. A `BufferedWriter` attempts to flush pending characters during close. If the filesystem reports an error at that point, the body may have accepted every character without the complete output making it to the file. Count the operation as successful after the resource scope exits normally. That boundary still does not prove the data will survive a power loss; durability is a separate guarantee.

Report exceptions as throwables, not just message strings. `System.Logger` is the JDK’s logging interface. Its overload taking a message and a throwable gives the logging implementation the full failure, including its suppressed exceptions. Logging only `getMessage()` discards that information from the log call. Log at a boundary that can add useful context, such as which output file this job tried to write, rather than repeating the same stack trace at each layer.

```java
package com.example.imports;

import java.io.BufferedWriter;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class ImportReport {

    private static final System.Logger LOGGER =
            System.getLogger(ImportReport.class.getName());

    public static boolean write(Path target, String contents) {
        try (BufferedWriter writer = Files.newBufferedWriter(target)) {
            writer.write(contents);
        } catch (IOException failure) {
            LOGGER.log(System.Logger.Level.ERROR,
                    "Could not write import report " + target,
                    failure); // Pass the throwable, not just its message.
            return false;
        }
        return true; // Reached only after the writer closes successfully.
    }
}
```

Logging does not repair partial output. If readers must never see a half-written report, write to a separate file, close it successfully, and only then publish it with a move whose guarantees match your filesystem and replacement policy. Keep that publishing step outside the writer scope so it cannot run before the final flush. Decide how to handle an unsupported atomic move rather than promising atomic replacement on every provider.

```mermaid
flowchart TD
    A["Write report"] --> B["Close writer"]
    B -->|"Close succeeds"| C["Check write result"]
    B -->|"Close fails"| E["Report failure"]
    C -->|"Write succeeded"| D["Allow publication"]
    C -->|"Write failed"| E
```
1. **Write report** attempts the body operation. Whether it completes or throws, the scope goes on to **Close writer**.
2. **Close writer** attempts final output and cleanup. The **Close fails** branch goes to **Report failure**; if writing had already failed, the close exception is normally suppressed on that earlier failure.
3. The **Close succeeds** branch reaches **Check write result**. This is a decision about the outcome of the scope, not a separate boolean that try-with-resources maintains.
4. If **Write succeeded**, **Allow publication** means the output may proceed to the next step. It does not say that the next step will succeed or that a file is durable.
5. If **Write failed**, **Report failure** keeps the write exception as primary even though cleanup succeeded. Do not publish the output as though close fixed the failed write.

Scope length matters under load. If a task opens a file before waiting in a work queue, or holds a connection while making a slow call to another service, the resource stays occupied for the entire wait. A pool is a bounded supply of reusable resources: when every lease is held, the next borrower waits or fails according to the pool’s configuration. Narrow the scope around work that truly needs the resource. Do not move the boundary so far inward that you repeatedly open the same file for every row.

There is also a boundary the statement cannot see: the inside of a failed initializer. If a factory opens a file and then validates its format before returning, validation can fail after the file was opened but before the caller receives a reference. The factory must close the file on that path. In the caller, listing resources separately helps when constructing the second object can fail after the first object has already opened. Do not assume you can close both layers of an arbitrary wrapper twice: `Closeable` requires repeated close calls to have no effect after closure, but `AutoCloseable` has no general requirement that repeated calls be harmless.

**Key points**
- Record success only after cleanup; a buffered output failure can first appear in `close()`.
- Pass the full throwable to logging so secondary failures remain available for diagnosis.
- Keep scarce resources out of unrelated waits, and make factories clean up failed construction.

## What Try-with-Resources Is NOT

```mermaid
flowchart TD
    A["Resource lifetime question"] --> B["Borrowed reader"]
    A --> C["Deferred work"]
    A --> D["Partial output"]
    B --> E["Let the owner close"]
    C --> F["Close where work finishes"]
    D --> G["Use a publication protocol"]
```
1. **Resource lifetime question** is the starting point. Ask who owns the resource, when its last use occurs, and what failure can leave behind.
2. **Borrowed reader** leads to **Let the owner close**. Adding a cleanup scope in a borrower can break the caller’s next read.
3. **Deferred work** leads to **Close where work finishes**. The statement tracks the block, not work scheduled for later or returned for later consumption.
4. **Partial output** leads to **Use a publication protocol**. Releasing a writer cannot reverse effects it already had on the target file.

### Not Permission to Close a Borrowed Object

A helper that reads a header from an already-open reader should leave the reader ready for the caller’s next operation. The bad version uses a legal existing-variable header, but makes the wrong ownership decision. The correct version propagates failures without taking over cleanup.

```java
package com.example.imports;

import java.io.BufferedReader;
import java.io.IOException;

public final class BorrowedHeaders {

    public static String readAndCloseByMistake(BufferedReader reader)
            throws IOException {
        try (reader) { // The caller still owns this reader.
            return reader.readLine();
        }
    }

    public static String read(BufferedReader reader) throws IOException {
        return reader.readLine(); // The caller can read the next line.
    }
}
```

### Not a Lifetime for Deferred Work

A stream returned by `Files.lines(Path)` lazily reads a file: obtaining the stream does not obtain all the lines. A terminal operation such as `count()` performs the traversal. Returning the stream from inside its own cleanup scope hands the caller a stream that is already closed. Consume it in the scope, or explicitly hand ownership to a caller that will close it. The same reasoning applies to a task submitted to another thread: scheduling it inside the scope is not the same as waiting for its last use of the resource.

```java
package com.example.imports;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.stream.Stream;

public final class LineCounts {

    public static Stream<String> closedTooSoon(Path source) throws IOException {
        try (Stream<String> lines = Files.lines(source)) {
            return lines; // The caller receives a closed stream.
        }
    }

    public static long count(Path source) throws IOException {
        try (Stream<String> lines = Files.lines(source)) {
            return lines.count(); // Traversal finishes before cleanup.
        }
    }
}
```

### Not Rollback or a Shutdown Guarantee

Rollback means reversing effects of work after it fails. Closing `TextFileCopy`’s writer does not restore an old target after truncation or remove bytes already written by a failed copy. If partial output is acceptable, say so in the API contract. If it is not, use a separate publication step. The statement also depends on Java control flow being able to leave the scope: it cannot run `close()` if the process is forcibly killed or the machine loses power.

**Key points**
- A legal resource header can still violate ownership.
- Finish lazy or asynchronous work before its resource scope exits.
- Cleanup is not rollback, atomic publication, or protection against abrupt process loss.

## Putting It All Together

Return to the supplier import. The first line must be `sku,price`, and this step only needs to count the remaining lines. The import method owns the reader. The helper borrows it for header validation, then returns control to the owner so the body can continue reading. The count records physical data lines, not validated prices, and the method advertises that limit in its name.

```java
package com.example.imports;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class SupplierPriceFile {

    public static long countDataLines(Path source) throws IOException {
        try (BufferedReader reader = Files.newBufferedReader(source)) {
            String header = BorrowedHeaders.read(reader);
            if (!"sku,price".equals(header)) {
                throw new IOException("Expected sku,price header in " + source);
            }

            long count = 0;
            while (reader.readLine() != null) {
                count++;
            }
            return count; // A close failure still prevents a successful return.
        }
    }
}
```

```mermaid
flowchart TD
    A["Open supplier file"] -->|"Open succeeds"| B["Validate header"]
    A -->|"Open fails"| F["Report import failure"]
    B -->|"Header accepted"| C["Count data lines"]
    B -->|"Header rejected"| D["Close reader"]
    B -->|"Header read throws"| D
    C --> D
    D -->|"No failure"| E["Return count"]
    D -->|"Failure present"| F
```
1. **Open supplier file** acquires the reader. If **Open succeeds**, continue to **Validate header**. If **Open fails**, go to **Report import failure** without a reader to close.
2. **Validate header** borrows the reader for one line. If **Header accepted**, continue to **Count data lines**. If **Header rejected**, throw the validation error and go to **Close reader**. A read error here also goes to cleanup.
3. **Count data lines** reads to the end of the file. It reaches **Close reader** whether it finishes or throws midway.
4. **Close reader** makes the final cleanup attempt. With **No failure**, **Return count** sends the computed value to the caller.
5. With **Failure present**, **Report import failure** means the caller receives an exception rather than the count. If validation and close both throw, the validation error stays primary and the close error travels with it.

Verify the behavior at three boundaries: a file with the expected header and two data lines returns `2`; an empty file throws the header error; and `SuppressionDemo` shows that a cleanup failure does not erase a body failure. The third case uses a resource whose close method is deliberately predictable instead of relying on an operating-system fault to happen during a test.

Use this statement when the ownership lifetime fits a block. If a resource must cross a method boundary, make the new owner explicit and put the cleanup where that owner finishes. The test of the design is whether you can point to the open, the last use, the close attempt, and the exception the caller sees.

**Key points**
- Keep an owned resource in the smallest scope that covers all of its uses.
- Borrowing helpers should do their work without silently ending the caller’s resource lifetime.
- Verify both failure paths: the body fails, and cleanup fails while another failure is already propagating.
