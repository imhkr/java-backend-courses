# Exceptions Done Right

A payments service reads the maximum refund amount from a local file. One morning, the file cannot be read. The code catches the exception and returns `0`, so every refund is rejected as over the limit. Support sees a policy problem; the actual problem is that the service never read the policy.

A developer removes the fallback and lets `IOException` travel up to the payment handler. The false rejects stop, but the handler now has to know that refund policy lives in a file. When the policy moves to another storage system, the payment handler will have to change again.

The team gives the failure a name that makes sense to the caller: `RefundLimitUnavailableException`. The file reader creates it and keeps the original exception. The handler can now decline to make a decision without pretending the customer broke a rule, and the operator can still see why the read failed.

The design rests on one question: what can the code at this layer do with this failure? The reader can explain which policy it tried to load. The handler can choose a safe outcome. Neither can turn an unreadable file into a legitimate refund limit.

**An exception is a `Throwable` object that, when thrown, interrupts normal execution and transfers control to a matching handler or escapes the current thread.**

## Start With the Caller’s Decision

For the caller, there are three different outcomes. A refund within the limit is approved. A refund above the limit is rejected by policy. If the service cannot get the limit, it cannot make either decision. The first two are normal results. Only the third is a failure to carry out the operation.

```mermaid
flowchart TD
    A["Read refund limit"] -->|Valid limit| B["Compare refund amount"]
    A -->|Read or validation fails| C["Cannot decide"]
    B -->|Within limit| D["Approve"]
    B -->|Above limit| E["Reject by policy"]
```
1. **Read refund limit** loads and checks the value. A valid limit goes to **Compare refund amount**; a read or validation failure goes to **Cannot decide** because there is no trustworthy value.
2. **Compare refund amount** uses the available limit. An amount at or below it goes to **Approve**; an amount above it goes to **Reject by policy**.
3. **Cannot decide** is different from both **Approve** and **Reject by policy**. It says the service could not evaluate the rule, not that the refund passed or failed it.

Java gives you two categories of exceptions. A *checked exception*, such as `IOException`, must be caught or declared in a `throws` clause if it can escape a method. The compiler enforces that rule at call sites. The requirement is useful when you want a dependency failure to be visible in the method’s contract.

An *unchecked exception* is a `RuntimeException` or `Error`, or a subclass of either. The compiler does not require callers to catch or declare it. `IllegalArgumentException` is a `RuntimeException` commonly used when a caller violates a method’s rules. An `Error`, such as `OutOfMemoryError`, usually signals a problem application code should not try to handle as a normal business outcome.

Checked does not mean recoverable. Unchecked does not mean fatal. A checked `IOException` can force a request to stop; an unchecked `NumberFormatException` can be handled after parsing a specific input. The choice is about what the method promises and which obligations you want the compiler to enforce, not how severe the failure feels.

Here is the original failure in code. A zero limit is a legitimate configuration: it means no positive refund is allowed. That is exactly why it cannot also mean “reading the file failed.”

```java
package com.example.refunds;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class ZeroOnFailureRefundLimits {
    private final Path limitFile;

    public ZeroOnFailureRefundLimits(Path limitFile) {
        this.limitFile = limitFile;
    }

    public long readLimitCents() {
        try {
            return Long.parseLong(Files.readString(limitFile).strip());
        } catch (IOException | NumberFormatException failure) {
            return 0; // A failed read now looks like a valid zero limit.
        }
    }
}
```

The `|` in that `catch` is a *multi-catch*: either listed type executes the same handler. The grouping is not the problem. Both failures really do have the same meaning to the caller. The problem is that the handler returns an ordinary value instead of preserving that meaning. A log statement next to `return 0` would help an operator investigate, but it would not fix the wrong decision.

**Key points**
- Keep normal rejection distinct from failure to evaluate a rule.
- Checked exceptions make the compiler enforce catch-or-declare, not recovery.
- A fallback must preserve the meaning of the result, not just fit its type.

## Translate at the Boundary

A *boundary* is a place where one part of a program hands work to another under a different contract. The file reader knows about paths, text and integer parsing. The refund handler needs a validated limit. *Exception translation* changes a lower-level failure into the failure named by the caller’s contract.

```mermaid
flowchart LR
    A["File read failure"] --> C["Refund limit unavailable"]
    B["Invalid limit text"] --> C
    C --> D["Refund handler"]
```
1. **File read failure** becomes **Refund limit unavailable**. The translation keeps the read exception so an operator can diagnose the storage problem.
2. **Invalid limit text** also becomes **Refund limit unavailable**. The handler needs the same outcome as for a read failure, but the original parsing exception explains a different repair.
3. **Refund limit unavailable** reaches **Refund handler**, which can decline to decide without knowing how the limit is stored.

A *cause* is the exception that explains why another exception was created. Pass the original object to the constructor, not just its message. The cause keeps its type, its own stack trace and any further causes. A stack trace is a snapshot of the active method calls on a thread.

```java
package com.example.refunds;

public final class RefundLimitUnavailableException extends Exception {
    public RefundLimitUnavailableException(String message, Throwable cause) {
        super(message, cause);
    }
}
```

The exception carries the policy operation in its message. It does not need a separate subclass for every possible defect in the file: the refund handler has no different action to take for an unreadable file versus an invalid one.

```java
package com.example.refunds;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Objects;

public final class FileRefundLimits {
    private final Path limitFile;

    public FileRefundLimits(Path limitFile) {
        this.limitFile = Objects.requireNonNull(limitFile, "limitFile");
    }

    public long readLimitCents() throws RefundLimitUnavailableException {
        String contents;
        try {
            contents = Files.readString(limitFile);
        } catch (IOException failure) {
            throw new RefundLimitUnavailableException(
                    "Cannot read the refund limit file", failure);
        }

        long limitCents;
        try {
            limitCents = Long.parseLong(contents.strip());
        } catch (NumberFormatException failure) {
            // Keep the parser's exception as the cause.
            throw new RefundLimitUnavailableException(
                    "Refund limit must be an integer number of cents", failure);
        }

        if (limitCents < 0) {
            throw new RefundLimitUnavailableException(
                    "Refund limit must not be negative", null);
        }

        return limitCents;
    }
}
```

The `try` around `Files.readString` owns read failures. The `try` around `Long.parseLong` owns parse failures, including numbers too large for `long`. A negative integer parses correctly, so the explicit validation creates an exception with no cause. There is no earlier exception to attach.

Notice what is outside those handlers. A `null` path is rejected at construction because that is a mistake by the code wiring the reader. It is not a stored policy that happens to be unavailable. Catching `Exception` around the whole method would blur that distinction and could hide new bugs when the method changes.

The contract is checked because the callers in this example can make a useful decision about an unavailable policy. You do not need a custom exception or a wrapper at every method call. If the next method has the same contract and adds no useful context, let the exception pass through unchanged.

**Key points**
- Translate where the meaning changes, not at every layer.
- Attach the original `Throwable` as the cause when there is one.
- Keep each `try` narrow enough to say what its handler is responsible for.

## Under the Hood

Two different instructions are visible in the source. `throws RefundLimitUnavailableException` declares a possible outcome to the compiler and to readers. `throw new RefundLimitUnavailableException(...)` creates an object and starts a transfer of control. The declaration does not install a handler. A `catch` block does.

Suppose the file contains `abc`. Consider a caller named `RefundDecisions` that catches `RefundLimitUnavailableException` around the call to `readLimitCents`. The parsing call and both exception transfers occur on the same thread; none of them starts a worker or schedules a callback.

```mermaid
sequenceDiagram
    participant D as Decisions
    participant F as File limits
    participant P as Long parser
    participant J as JVM
    D->>F: Read limit
    F->>P: Parse abc
    P->>J: Throw format exception
    J->>F: Enter parse handler
    F->>J: Throw policy exception
    J->>D: Enter unavailable handler
```
1. **Decisions** calls **File limits**, entering `FileRefundLimits.readLimitCents` on the current thread. In this example the file read succeeds.
2. **File limits** calls **Long parser**, `Long.parseLong`, with `abc` after stripping surrounding whitespace.
3. **Long parser** throws a `NumberFormatException`. **JVM** takes over control flow because the parser cannot return a `long`.
4. **JVM** finds no matching handler in the active parsing calls and unwinds them. It enters the parse handler in **File limits** because the call occurred inside that handler’s protected range and the type matches.
5. **File limits** constructs a `RefundLimitUnavailableException` with the format exception as its cause and throws it. **JVM** searches again for a handler, this time for the new exception’s type.
6. **JVM** finds no matching handler for the new throw in **File limits**, so that method exits without returning. It enters the unavailable handler in **Decisions**, which chooses the outcome for this request.

### What the compiler records

A *class file* is the compiled representation the JVM loads for a Java type. It contains the method’s *bytecode*, the instructions the JVM executes or compiles further. For the `try` and `catch` statements, `javac` writes an *exception table* into the method’s `Code` attribute. Each relevant entry identifies a protected bytecode range, a handler location and a catch type.

The protected range matters as much as the type. The entry for `NumberFormatException` covers the parsing call, not the instructions that construct the policy exception inside the handler. The policy exception therefore does not cause execution to jump back into that same handler. The JVM also does not search down the cause chain to find a match: a handler for `NumberFormatException` does not match a `RefundLimitUnavailableException` with that cause.

The compiler checks the method’s `throws` declaration separately from building the exception table. A method can declare a checked exception without catching anything, in which case that declaration alone adds no exception-table entry. At load time the JVM reads the class-file structures; on a successful call it follows the normal instructions without running a handler.

### What changes when a throw happens

A *stack frame* is the execution state of one active method call, including its local variables and the temporary values used by bytecode instructions. In the JVM execution model, when `athrow` throws an exception object, the runtime checks the current method’s exception table in order. An entry matches if the current instruction is in its protected range and either the thrown object is an instance of the entry’s catch type or the entry is a catch-all (`catch_type` is zero). On a match, the JVM clears the frame’s temporary values, places the exception reference on the operand stack and transfers control to the handler. The handler’s compiled instructions can then store that reference in its `catch` variable.

Without a match, the JVM *unwinds* the frame: it discards that frame and continues the search in the caller at the instruction that made the call. That is why a caller can catch a failure thrown several methods deeper without any of the intermediate methods catching it. If no frame handles it, the exception reaches the thread’s uncaught-exception handling and the thread terminates. It does not by itself terminate every thread in the process.

The trace belongs to the exception object, not to the matching process. Standard `Throwable` constructors fill in the trace when the object is created. Constructing the policy exception captures a trace at the translation site; the saved cause retains the trace from the parsing failure. Rethrowing an existing exception with `throw failure;` does not recapture its trace. That is why keeping the cause gives you information that the wrapper alone cannot supply.

### See It Yourself

Save each public type in its own `.java` file under `src/com/example/refunds/`. To inspect the bytecode, compile the exception and reader, then disassemble the reader:

```bash
javac -d out \
  src/com/example/refunds/RefundLimitUnavailableException.java \
  src/com/example/refunds/FileRefundLimits.java
javap -classpath out -c -v com.example.refunds.FileRefundLimits
```

In `readLimitCents`, find the `Exception table:` and the entries for `java/io/IOException` and `java/lang/NumberFormatException`. Compare each entry’s protected range with the instruction offsets for the read and parse calls. Then find the handler instructions that construct the wrapper and finish with `athrow`. The `Exceptions` attribute names the checked exception from the method declaration; it is separate from the handler table.

To watch the runtime route, run the demo in the final section with `abc` in the file. Set one breakpoint on the wrapper creation in the parse handler and another in `RefundDecisions`’ unavailable handler. At the first breakpoint, the parser is no longer an active frame, but `failure.getStackTrace()` still records where the cause was created. At the second breakpoint, inspect the wrapper and `getCause()` to see the two traces.

**Key points**
- `throws` declares what may escape; an exception-table entry tells the JVM where to catch.
- A handler matches the thrown object’s type and a protected instruction range, not the cause.
- Unwinding removes active calls, but it does not erase the trace already saved in the exception.

## Make Failure Safe Under Load

A request boundary is the layer that turns the result of a single request into an answer for its caller. It can make a useful choice when policy is unavailable: return a distinct outcome, record the failure and avoid changing any payment state. It is also a good place to avoid logging the same exception in every method through which it passes.

```mermaid
flowchart TD
    A["Policy failure"] --> B["Request boundary"]
    B --> C["Caller response"]
    B --> D["Failure counter"]
    B --> E["Diagnostic log"]
```
1. **Policy failure** reaches **Request boundary** as `RefundLimitUnavailableException`. The boundary knows how the failed operation affects this request.
2. **Request boundary** sends **Caller response**, a stable outcome that says no decision was made. The response does not carry the exception or file contents.
3. **Request boundary** updates **Failure counter**, a running total that lets operators see whether the problem is recurring even if individual logs are limited.
4. **Request boundary** writes **Diagnostic log**, subject to a logging policy, so an operator can inspect the cause without sending it to the caller.

Exceptions have costs even when the handlers are correct. Creating a new exception normally captures stack information. A thrown exception may unwind several frames. Rendering a full trace adds formatting and log output. When every request hits the same invalid file, every request can pay those costs, and repeated traces can crowd out other useful logs. The bigger issue may be the repeated file read itself: doing it on the request thread ties response time to storage on both healthy and failing paths.

Choose where freshness belongs before adding a cache. If the policy may change only on deployment, load and validate it at startup and refuse to serve refunds with no valid policy. If it must change at runtime, a *snapshot* is a validated value held in memory for requests to read. Reload it separately and publish it only after validation succeeds. Decide explicitly whether requests may keep using the last valid value and for how long. A stale, higher limit can approve a refund that the new policy would reject.

Do not retry every exception. Repeating a parse against unchanged text cannot repair it. A temporary read problem might clear, but retries add work at the moment a dependency is failing. Retries need a bound on attempts and time, and the operation must be safe to repeat. Reading policy again is not the same as submitting a refund again: if the first submission reached the payment provider but its response was lost, a second submission can duplicate the refund.

Finally, review failure paths that can replace the exception you meant to preserve. A `finally` block runs when control leaves its associated `try`, including on an exception. If `finally` itself throws or returns, that new outcome can replace the pending one. Here is a wrong and right way to read the first line when you do have to manage an open reader:

```java
package com.example.refunds;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class RefundLimitLineReaders {
    private RefundLimitLineReaders() {
    }

    public static String readWithFinally(Path path) throws IOException {
        BufferedReader reader = Files.newBufferedReader(path);
        try {
            return reader.readLine();
        } finally {
            reader.close(); // A close failure can replace a read failure.
        }
    }

    public static String readWithResource(Path path) throws IOException {
        try (BufferedReader reader = Files.newBufferedReader(path)) {
            return reader.readLine(); // A read failure remains the primary one.
        }
    }
}
```

A *try-with-resources* statement closes the declared resource when the body exits. If the body and `close()` throw distinct exceptions, the body’s exception propagates. The close failure is attached as a *suppressed exception*, available through `getSuppressed()`, if suppression is enabled on the primary exception. If both throw the very same object, the attempt to suppress it on itself throws `IllegalArgumentException`. A suppressed exception is a secondary failure during cleanup, not the cause of the original failure. If only the close throws, that close failure propagates on its own.

**Key points**
- Count failures and log enough to diagnose them without printing a trace for every failed request.
- Retry only failures that can clear, and only when repeating the operation is safe.
- Define how long a last-known-good policy may be used before depending on it.
- Keep cleanup failures from masking the original exception.

## What Exceptions Are NOT

```mermaid
flowchart TD
    A["Unexpected outcome"] -->|Normal business result| B["Return a result"]
    A -->|Known failure with a safe action| C["Handle it here"]
    A -->|No safe action here| D["Let it propagate"]
```
1. **Unexpected outcome** is the starting question: unexpected to the customer does not necessarily mean exceptional to the program.
2. **Return a result** is for a normal business outcome, such as rejection after checking a valid limit.
3. **Handle it here** is for a known failure when this layer can take a safe action, such as returning that no decision was made.
4. **Let it propagate** is for a failure this layer cannot safely resolve. Another layer may have the context to handle it; this one should not invent a success value.

### Not a substitute for a normal result

A refund above the limit is a decision the service was designed to make. Give it a named result rather than making callers catch an exception just to distinguish approval from rejection. The value `0` is also an ordinary policy value. Reserve exceptions for a failed operation or a violated contract, not merely a result someone did not want.

### Not an instruction to catch everything

`catch (Exception failure)` catches checked exceptions and unchecked exceptions derived from `RuntimeException`, including programming defects such as `NullPointerException`; it does not catch `Error`. In a policy reader, that breadth can relabel an unrelated defect as a storage outage. A framework at the outer request boundary can use broader handling to report an unexpected failure, but that is different from teaching application code to treat every exception as a known condition. In particular, do not catch `Throwable` to keep ordinary request processing going after an `Error`.

Cancellation is another reason to know what you caught. `InterruptedException` is how certain blocking JDK methods tell a thread that it was interrupted while waiting. If your method can declare it, let it propagate. If you must catch it without rethrowing it, typically restore the interrupt with `Thread.currentThread().interrupt()` and stop the work rather than resuming it as if nothing happened. Translating it as “policy unavailable” and continuing would discard the cancellation signal.

### Not a rollback

Throwing an exception changes control flow; it does not undo a mutation, delete a published message or recall a request sent to a payment provider. A transaction is a group of changes that its managing system commits or rolls back as a unit. That guarantee comes from the transaction manager and the resources it controls, not from Java’s `throw`. In this example, evaluate the policy before submitting the refund. Then an unavailable limit leaves you with a failed decision rather than a payment action to reconcile.

**Key points**
- Return values for outcomes the caller should routinely branch on.
- Catch a known failure only where you can respond safely.
- Treat state changes and cancellation as separate obligations from exception propagation.

## Putting It All Together

The decision layer returns a *result enum*, a type with a fixed set of named values. It catches the policy failure because it can distinguish that failure from a rejection. It rejects invalid method arguments separately, before touching the file. It does not submit a refund; the caller may proceed only after receiving `APPROVED`.

```mermaid
flowchart LR
    A["Refund request"] --> B["Refund decisions"]
    B --> C["File refund limits"]
    C -->|Validated limit| B
    C -->|Policy exception| B
    B --> D["Approved or over limit"]
    B --> E["Policy unavailable"]
```
1. **Refund request** passes a positive amount in cents to **Refund decisions**. That amount is the input to the policy decision.
2. **Refund decisions** calls **File refund limits** to get a trustworthy maximum before allowing anything to be submitted.
3. **File refund limits** returns a **Validated limit** on success. It throws the declared **Policy exception** for an `IOException`, unparseable text, or a negative limit. Other exceptions that this implementation does not catch propagate unchanged.
4. **Refund decisions** compares a validated limit with the requested amount and returns **Approved or over limit**, the two outcomes of evaluating the rule.
5. **Refund decisions** catches the known policy exception and returns **Policy unavailable**. This path neither approves the refund nor blames the customer for exceeding the limit.

```java
package com.example.refunds;

import java.util.Objects;

public final class RefundDecisions {
    private static final System.Logger LOGGER =
            System.getLogger(RefundDecisions.class.getName());

    public enum Outcome {
        APPROVED,
        OVER_LIMIT,
        POLICY_UNAVAILABLE
    }

    private final FileRefundLimits limits;

    public RefundDecisions(FileRefundLimits limits) {
        this.limits = Objects.requireNonNull(limits, "limits");
    }

    public Outcome decide(long requestedCents) {
        if (requestedCents <= 0) {
            throw new IllegalArgumentException("Refund must be positive");
        }

        long limitCents;
        try {
            limitCents = limits.readLimitCents();
        } catch (RefundLimitUnavailableException failure) {
            LOGGER.log(System.Logger.Level.WARNING,
                    "Refund policy could not be evaluated", failure);
            return Outcome.POLICY_UNAVAILABLE; // No policy decision was made.
        }

        return requestedCents <= limitCents
                ? Outcome.APPROVED
                : Outcome.OVER_LIMIT;
    }
}
```

This version logs the cause for the exercise. A high-traffic service should count every unavailable outcome but limit repeated diagnostic traces. Also check what exceptions contain: `NumberFormatException` can include the rejected input in its message. That can be useful for a local numeric policy file, but if the input can contain secrets or customer data, keep raw traces out of broadly accessible logs and never return them in the caller response.

```java
package com.example.refunds;

import java.nio.file.Path;

public final class RefundDemo {
    private RefundDemo() {
    }

    public static void main(String[] args) {
        if (args.length != 1) {
            throw new IllegalArgumentException("Pass the path to the limit file");
        }

        FileRefundLimits limits = new FileRefundLimits(Path.of(args[0]));
        RefundDecisions decisions = new RefundDecisions(limits);
        System.out.println(decisions.decide(2_500));
    }
}
```

Compile the four classes used by the demo and start it three times with the same refund amount and different policy contents:

```bash
javac -d out \
  src/com/example/refunds/RefundLimitUnavailableException.java \
  src/com/example/refunds/FileRefundLimits.java \
  src/com/example/refunds/RefundDecisions.java \
  src/com/example/refunds/RefundDemo.java

printf '2500\n' > refund-limit.txt
java -cp out com.example.refunds.RefundDemo refund-limit.txt

printf '2000\n' > refund-limit.txt
java -cp out com.example.refunds.RefundDemo refund-limit.txt

printf 'abc\n' > refund-limit.txt
java -cp out com.example.refunds.RefundDemo refund-limit.txt
```

The program prints `APPROVED`, then `OVER_LIMIT`, then `POLICY_UNAVAILABLE`. The first run checks the exact boundary: 2,500 cents is within a 2,500-cent limit. The last run also submits a warning to the logger. If the warning and its trace are emitted, look for the wrapper’s message and the `NumberFormatException` cause. Replace `abc` with `-1` to exercise validation without a parsing cause. Run against a path that does not exist to exercise the read handler instead. Those last two cases produce the same caller outcome, but they give an operator different evidence about what to fix.

**Key points**
- Verify approval, policy rejection and unavailable policy as separate paths.
- Keep storage detail in the cause and caller-facing meaning in the outcome.
- Make the policy decision before any irreversible action.
