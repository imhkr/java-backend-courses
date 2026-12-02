# Streams Fundamentals

At 09:00, the operator of a payment service opens the review queue. The endpoint has already loaded a page of payments. Its job is to show up to two payment IDs: only captured payments worth at least 10,000 cents, in the order they appear on the page.

The first implementation builds a second list of eligible payments, walks that list to extract IDs, then trims the result to two. It returns the right answer, but it checks every payment even when the first two qualify. The extra work shows up on a busy morning, when many requests follow the same path.

The team rewrites the transformation as a pipeline: a sequence of steps that takes the page as input, keeps eligible payments, extracts their IDs, and stops after two. The endpoint keeps its existing database query. Only the work between the loaded page and the response changes.

The useful question is not whether the rewrite has fewer lines. It is whether you can tell when the checks run, how much of the page gets read, and who owns any resources involved. Those answers determine whether the same approach belongs in the next endpoint.

**A Java stream is a single-use pipeline for processing elements from a source. Terminal operations such as `toList()` drive evaluation as needed; `iterator()` and `spliterator()` instead let the caller drive traversal.**

## Start With the Result You Need

Start with the type you want back. The endpoint receives a `List<Payment>` and returns a `List<String>`. The input list is the **source**: the object the stream reads elements from. The output list is a new result, not a change to the input list. This distinction matters when another part of the request still needs the original payments.

A stream pipeline has **intermediate operations**, which return another stream, and a **terminal operation**, which asks for a result or a final action. In this case, `filter` keeps payments that meet a condition, `map` turns each survivor into its ID, and `limit` caps the number of IDs. All three are intermediate. The terminal operation, `toList`, collects the IDs into a list.

```mermaid
flowchart LR
    A["Payment page"] --> B["Keep eligible payments"]
    B --> C["Extract payment IDs"]
    C --> D["Take at most two"]
    D --> E["Build result list"]
```
1. **Payment page** supplies `Payment` values from the already-loaded list.
2. **Keep eligible payments** checks each payment it receives. A rejected payment goes no farther.
3. **Extract payment IDs** reads the ID from each survivor. From this point on, the elements are strings, not payments.
4. **Take at most two** forwards no more than two IDs. Once it has forwarded the second, the traversal can stop.
5. **Build result list** stores the forwarded IDs and returns the list. The boxes describe what happens to an element, not five separate passes over the page.

The order in which the source presents elements is its **encounter order**. A `List` has an encounter order: index zero, then index one, and so on. In this pipeline, “first two” means the first two eligible payments in that order. It does not mean the two highest amounts. If the page came from a database query, the query needs an explicit order with a tie-breaker if the order must stay stable across requests.

An intermediate operation is **lazy**: adding it describes work but does not start the traversal. `limit(2)` is also **short-circuiting**: it can make further input unnecessary. If the first two payments qualify, this sequential pipeline does not need a third. If only one qualifies, it must reach the end to establish that there is no second match. The limit bounds the output, not the number of eligibility checks in the worst case.

Ask what question the caller needs answered before choosing a terminal operation. A list is appropriate for rendering the review queue. To answer “does any payment qualify?”, use `anyMatch` with the eligibility rule. It returns a boolean and can stop at the first match without building a list.

**Key points**
- The source supplies elements; the terminal operation determines the result.
- `filter` keeps elements, `map` changes them, and `limit` caps what passes downstream.
- A limit bounds output size, not how much input must be inspected.
- “First” has business meaning only if the source order has business meaning.

## Write the Pipeline and Check Its Rules

The example uses a record, a Java type that declares named data components and generates accessors for them. A payment has an ID, an amount in cents, and a status. Using cents keeps this rule an integer comparison: a payment worth exactly 10,000 cents qualifies if it is captured.

```java
package com.example.review;

public record Payment(String id, long amountInCents, Status status) {
    public enum Status {
        PENDING,
        CAPTURED,
        REFUNDED
    }
}
```

A **lambda** is a short expression that supplies behavior, such as a condition to check for each input. A **method reference** points to an existing method that supplies that behavior. `ReviewQueue::isEligible` supplies a condition that takes a payment and returns `true` or `false`. `Payment::id` supplies a transformation that takes a payment and returns its ID.

```java
package com.example.review;

import java.util.List;

public final class ReviewQueue {
    private static final long MINIMUM_REVIEW_AMOUNT_IN_CENTS = 10_000;
    private static final int REVIEW_QUEUE_SIZE = 2;

    public List<String> firstTwoIds(List<Payment> payments) {
        return payments.stream()
                .filter(ReviewQueue::isEligible)
                .map(Payment::id)
                .limit(REVIEW_QUEUE_SIZE) // Count eligible IDs, not input rows.
                .toList();
    }

    public boolean hasEligiblePayment(List<Payment> payments) {
        return payments.stream().anyMatch(ReviewQueue::isEligible);
    }

    public static boolean isEligible(Payment payment) {
        return payment.status() == Payment.Status.CAPTURED
                && payment.amountInCents() >= MINIMUM_REVIEW_AMOUNT_IN_CENTS;
    }
}
```

The fixture below puts two ineligible payments first. One has enough money but the wrong status; the other has the right status but is one cent short. Payment `p-103` tests the inclusive amount boundary. Payment `p-105` qualifies and is worth more than either displayed payment, but it arrives too late to make the result.

```java
package com.example.review;

import java.util.List;

public final class ReviewExample {
    public static void main(String[] args) {
        var payments = List.of(
                new Payment("p-101", 30_000, Payment.Status.PENDING),
                new Payment("p-102", 9_999, Payment.Status.CAPTURED),
                new Payment("p-103", 10_000, Payment.Status.CAPTURED),
                new Payment("p-104", 22_000, Payment.Status.CAPTURED),
                new Payment("p-105", 45_000, Payment.Status.CAPTURED));

        var reviewQueue = new ReviewQueue();
        System.out.println(reviewQueue.firstTwoIds(payments)); // [p-103, p-104]
        System.out.println(reviewQueue.hasEligiblePayment(payments)); // true
    }
}
```

```mermaid
flowchart TD
    A["Read next payment"] --> B["Eligible?"]
    B -->|No| A
    B -->|Yes| C["Keep its ID"]
    C --> D["Have two IDs?"]
    D -->|No| A
    D -->|Yes| E["Return the IDs"]
    A -->|Source exhausted| E
```
1. **Read next payment** starts at `p-101` and advances in page order. If no payment remains, it goes directly to **Return the IDs**, even if there are fewer than two.
2. **Eligible?** sends `p-101` and `p-102` back to **Read next payment** without keeping their IDs.
3. **Keep its ID** receives `p-103`, the first eligible payment, and keeps `p-103`.
4. **Have two IDs?** answers no for `p-103`, so **Read next payment** supplies `p-104`. It passes **Eligible?** and **Keep its ID** keeps `p-104`. This time the answer is yes.
5. **Return the IDs** produces `[p-103, p-104]`. The pipeline never requests `p-105`.

Do not move the limit simply because doing less work earlier sounds faster. Putting it before the filter answers “which of the first two payments qualify?” The fixture makes the difference visible: that version returns `[]`, while the original returns `[p-103, p-104]`.

```java
package com.example.review;

import java.util.List;

public final class ReviewOrderComparison {
    public List<String> checkOnlyFirstTwoPayments(List<Payment> payments) {
        return payments.stream()
                .limit(2) // Wrong for the queue: caps input before eligibility.
                .filter(ReviewQueue::isEligible)
                .map(Payment::id)
                .toList();
    }

    public List<String> checkUntilTwoPaymentsQualify(List<Payment> payments) {
        return payments.stream()
                .filter(ReviewQueue::isEligible)
                .limit(2) // Right: caps the number of eligible payments.
                .map(Payment::id)
                .toList();
    }
}
```

Moving `limit` before `map` in the corrected version preserves the result here. `Payment::id` produces exactly one string for each payment in the same order. Moving `limit` across `filter` does not preserve the result because `filter` can remove elements. Read each operation in terms of what it consumes and emits before reordering it.

**Key points**
- Name a business condition once and reuse it across terminal operations.
- `filter(...).limit(2)` means something different from `limit(2).filter(...)`.
- Check the amount boundary, too-few matches, and what happens after the limit.
- Use `anyMatch` when a boolean is the result the caller needs.

## Under the Hood

The `Stream` API defines the behavior you can rely on. The following trace describes how OpenJDK implements this sequential pipeline in Java 25. The internal class names are useful when debugging; they are not APIs your application should depend on.

Calling `payments.stream()` uses the `Collection.stream()` default method for the list in the example. It obtains a **spliterator**, a source traversal object that can advance one element at a time and may be able to split its remaining work into parts. This example is sequential, so it does not split the source. `StreamSupport.stream` creates a `ReferencePipeline.Head`, the first stage of a pipeline that carries object references. The head keeps the source spliterator; it does not start asking it for elements.

Calls to `filter`, `map`, and `limit` link more stages to that head. OpenJDK stores the links in `AbstractPipeline`. `filter` and `map` are **stateless** operations: each can handle the current element without remembering earlier ones. `limit` is **stateful** because it must track how many elements have passed. The stages also carry internal flags describing properties of the pipeline. For example, a source can report that its exact size is known, but `filter` cannot preserve that guarantee: knowing the page has five payments does not tell you how many will qualify.

Once `toList()` runs, OpenJDK's `ReferencePipeline.toList` asks `toArray` to obtain the elements before it creates the unmodifiable list. For this example, the terminal evaluation constructs a chain of **sinks**. A sink is an internal receiver that accepts an element and may send something to the next receiver. `AbstractPipeline.wrapSink` builds the chain backwards, starting with the result receiver and wrapping it with `limit`, then `map`, then `filter`. Building it backwards produces the forward order you wrote in Java.

```mermaid
sequenceDiagram
    participant App as Caller
    participant Pipe as Pipeline
    participant Src as Spliterator
    participant Chain as Sink chain
    participant Out as Result buffer
    App->>Pipe: Build stream and stages
    App->>Pipe: Call toList
    Pipe->>Chain: Wrap result receiver
    loop Until full or exhausted
        Pipe->>Chain: Check cancellation
        Pipe->>Src: Try to advance
        Src->>Chain: Send payment if present
        opt Payment qualifies
            Chain->>Out: Append mapped ID
        end
    end
    Out-->>Pipe: Supply collected IDs
    Pipe-->>App: Return unmodifiable list
```
1. **Caller** builds **Pipeline** from the list and its stages. **Spliterator** is ready to traverse, but nothing has asked it for a payment.
2. **Caller** calls `toList`. **Pipeline** wraps the result receiver to create **Sink chain**. This gives each stage a place to send its output without making a temporary list.
3. **Pipeline** checks **Sink chain** for cancellation before asking **Spliterator** to advance. Here cancellation means “the pipeline needs no more elements,” not “interrupt this thread.” If the chain is full, the loop ends before another advance.
4. If the chain still needs input, **Pipeline** asks **Spliterator** to advance. **Spliterator** sends the next payment to **Sink chain** if one is present; otherwise the loop ends because the source is exhausted.
5. Inside **Sink chain**, the filter drops rejected payments. For a qualifying payment, the map supplies its ID, the limit counts it, and **Result buffer** appends it. The next iteration begins with another cancellation check.
6. **Result buffer** supplies the collected IDs to **Pipeline**. **Pipeline** returns an unmodifiable list to **Caller**. All these calls execute on the same thread.

The short-circuit path uses `AbstractPipeline.copyIntoWithCancel` and `ReferencePipeline.forEachWithCancel`. That traversal asks the sink whether it has enough before calling `Spliterator.tryAdvance`. A payment that fails the filter never reaches the mapper or consumes a slot in the limit. After `p-104` fills the second slot, the limit requests cancellation on the next check, so `tryAdvance` is not called for `p-105`. `anyMatch` can also short-circuit, but its terminal operation controls the stop: a matching payment is enough to produce `true`.

There is no application-startup phase for the stream. The stage objects are built when request code assembles the pipeline, and the sink chain is built when that request asks for the result. The ordinary `stream()` call does not submit work to an executor or create a thread. If an eligibility check blocks, it blocks the thread that called the terminal operation.

The fused traversal avoids a complete filtered list and a separate mapped list. It does not mean the pipeline allocates nothing. It has stage objects, evaluation state, and result storage. In this example, the filter makes the final size unknown in advance, so evaluation accumulates the emitted IDs in a growable buffer before producing the array used for the list. With a two-item limit the result stays small; running the same operation without the limit can retain many more IDs.

### See It Yourself

Set a breakpoint in `ReviewQueue.isEligible` and run `ReviewExample`. The first `println` reaches it for `p-101`, `p-102`, `p-103`, and `p-104`, in that order. The second `println` starts a separate stream and reaches the breakpoint through `p-103`, where `anyMatch` stops. Inspect the stack on the first call to see the filter sink receive an element; set a breakpoint in `java.util.stream.ReferencePipeline.forEachWithCancel` with JDK sources attached to watch the traversal check for cancellation.

**Key points**
- Pipeline construction links operation stages without traversing the source.
- Terminal evaluation connects sinks and drives the spliterator on the caller's thread.
- A rejected element does not reach later stages or count toward `limit`.
- Fused traversal avoids intermediate lists, not all allocation.

## What a Stream Is NOT

```mermaid
flowchart TD
    A["What must the caller own?"]
    A --> B["Values to read again"]
    A --> C["A file to close"]
    A --> D["A working list to edit"]
    B --> E["Keep a list or start a new stream"]
    C --> F["Use try-with-resources"]
    D --> G["Make a mutable list"]
```
1. **What must the caller own?** asks you to distinguish the traversal from the values and resources it uses.
2. **Values to read again** calls for **Keep a list or start a new stream**. Save a result if you need the same values again, or traverse the source again with a fresh stream.
3. **A file to close** calls for **Use try-with-resources**. This Java statement closes the resource when control leaves the block, including when an exception is thrown.
4. **A working list to edit** calls for **Make a mutable list**. A mutable list lets the caller add, remove, or replace elements; `Stream.toList()` does not promise that capability.

### Not a reusable collection

Once a stream has been consumed by a terminal operation, do not call another operation on it. The stages have already been linked for that traversal, and the source may have advanced or been exhausted. In OpenJDK, the second terminal call in `countThenListIncorrectly` throws `IllegalStateException`.

```java
package com.example.review;

import java.util.List;

public final class ReviewReuse {
    public List<String> countThenListIncorrectly(List<Payment> payments) {
        var ids = payments.stream()
                .filter(ReviewQueue::isEligible)
                .map(Payment::id);
        System.out.println(ids.count());
        return ids.toList(); // Wrong: count already consumed this stream.
    }

    public List<String> listThenCount(List<Payment> payments) {
        var ids = payments.stream()
                .filter(ReviewQueue::isEligible)
                .map(Payment::id)
                .toList();
        System.out.println(ids.size()); // Right: read the materialized result.
        return ids;
    }
}
```

Here **materializing** means building a concrete result rather than keeping a description of how to obtain it. If the caller needs the IDs and their count, materialize once and read the size. If it only needs the count, call `count()` without building an ID list. If it needs two genuinely different traversals, start two fresh streams and budget for reading the source twice.

### Not a resource owner that closes itself after traversal

A stream from a list has no file handle to release. A stream returned by `Files.lines` does. Even if `findFirst` reads only one matching line, it does not close the stream. The method that opens the file should arrange to close it. Use try-with-resources so the caller receives a value rather than inheriting ownership of an open reader.

```java
package com.example.review;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Optional;

public final class ReviewLogReader {
    public Optional<String> firstFailureWithLeak(Path logPath) throws IOException {
        var lines = Files.lines(logPath);
        return lines.filter(line -> line.startsWith("REVIEW_FAILED ")).findFirst();
        // Wrong: the terminal operation does not close the file.
    }

    public Optional<String> firstFailure(Path logPath) throws IOException {
        try (var lines = Files.lines(logPath)) { // Right: close on every exit.
            return lines.filter(line -> line.startsWith("REVIEW_FAILED ")).findFirst();
        }
    }
}
```

`Optional<String>` represents a result that may contain one string or no string. It lets `findFirst` report that the file contains no matching line without returning a fabricated value. A failure to open the file is different from no match and propagates as `IOException`; an I/O failure during lazy traversal can surface as `UncheckedIOException`. The resource scope covers both normal and exceptional traversal. Without it, a single request can appear to work while repeated requests leave file descriptors open and eventually prevent new files from opening.

### Not a promise of a mutable result

`Stream.toList()` returns an unmodifiable list. Trying to append an ID to it throws `UnsupportedOperationException`. That is useful for a response whose membership is final. If code still needs to edit the result, request a mutable type at the point where ownership changes.

```java
package com.example.review;

import java.util.ArrayList;
import java.util.List;

public final class ReviewDraft {
    public List<String> appendIncorrectly(List<Payment> payments, String manualId) {
        var ids = new ReviewQueue().firstTwoIds(payments);
        ids.add(manualId); // Wrong: the stream result is unmodifiable.
        return ids;
    }

    public List<String> appendToDraft(List<Payment> payments, String manualId) {
        var ids = new ArrayList<>(new ReviewQueue().firstTwoIds(payments));
        ids.add(manualId); // Right: this draft owns its mutable copy.
        return ids;
    }
}
```

An unmodifiable list is not necessarily a deep copy. If it contains mutable objects, code that already holds a reference to one of those objects can still change it. The review queue avoids that distinction for its output by returning `String` IDs, which are themselves immutable.

**Key points**
- Reuse results or sources, not a consumed stream.
- Close I/O-backed streams with try-with-resources, even after a short-circuiting terminal operation.
- `toList()` is unmodifiable; make a mutable copy only when the caller needs one.

## Putting It All Together

At the request boundary, ask where the data lives, how much you need, and whether the pipeline performs any external actions. A stream is a good fit when the page is already in memory and the steps are local checks or transformations. The review queue fits: the source is bounded, the rule is cheap, the order comes from the page, and the response contains at most two strings.

```mermaid
flowchart TD
    A["Need first two eligible IDs"] --> B["Where is the candidate set?"]
    B -->|In the database| C["Filter, order, and limit in the query"]
    B -->|Already in memory| D["Does each step use local data?"]
    D -->|Yes| E["Use the sequential pipeline"]
    D -->|No| F["Make I/O explicit and bounded"]
```
1. **Need first two eligible IDs** fixes the result and its maximum size. It does not yet tell you which layer should find those IDs.
2. **Where is the candidate set?** separates values the Java application already has from rows it would need to fetch.
3. For **In the database**, **Filter, order, and limit in the query** lets the database return the requested rows without sending every candidate to Java. Use an explicit order and a tie-breaker to define “first.”
4. For **Already in memory**, **Does each step use local data?** checks whether the work really is a transformation or whether a method call reaches a remote system.
5. On **Yes**, **Use the sequential pipeline** to traverse the page and stop as soon as the result is known.
6. On **No**, **Make I/O explicit and bounded** by deciding what to fetch, how many calls a request may make, and how the request handles timeouts or partial failure.

Pushing a filter into the database can change the meaning of the request. “First two eligible payments across the account” is not the same as “first two eligible payments on the current page.” If another part of the endpoint also needs the unfiltered page, keep the two requirements separate. A Java stream cannot inspect rows that were never loaded, and a limit at the end of a Java pipeline does not reduce the size of an earlier database response.

Be wary of a `map` that looks cheap because it fits on one line. If it makes a blocking HTTP call for each row it processes, those calls run one at a time on the thread evaluating the sequential terminal operation. The cost depends on how many rows reach the mapper, not how many lines the Java code has. If external data is necessary, look for a bulk request or do the fetching as an explicit step with timeouts and a bound on the number of IDs. Switching to a parallel stream does not establish any of those limits.

A **side effect** is a change beyond returning a value: writing an audit event, incrementing shared state, or altering the input list. Do not hide a required side effect in a mapping function. The runtime can omit stages when they cannot affect the terminal result. For example, a list has a known size, and a `map` produces one output for each input. The `count()` terminal operation can return the size without invoking the mapper. When you need to print completed results, make that action explicit after the transformation.

```java
package com.example.review;

import java.util.List;

public final class ReviewOutput {
    public long printIdsIncorrectly(List<Payment> payments) {
        return payments.stream()
                .map(payment -> {
                    System.out.println(payment.id()); // Wrong: count may skip the mapper.
                    return payment.id();
                })
                .count();
    }

    public int printSelectedIds(List<Payment> payments) {
        var ids = new ReviewQueue().firstTwoIds(payments);
        for (var id : ids) {
            System.out.println(id); // Right: output is explicit and follows list order.
        }
        return ids.size();
    }
}
```

On the fixture, the first method can return `5` without printing any ID. The second method prints `p-103` and `p-104`, then returns `2`. The two methods count different things on purpose: the first demonstrates why counting source elements does not require mapping them; the second reports the number of selected IDs after printing those IDs. A durable audit record needs a separate design for storage and failure handling; replacing the `println` call with a database write does not provide those guarantees.

Finally, distinguish a bounded result from bounded memory throughout the pipeline. Adding `sorted` before `limit` changes “keep the first two” to “order the candidates, then take two.” For an ordinary unsorted source, `sorted` must gather and sort the candidates it receives before it can emit the first one; the following limit does not make that buffer two elements long. If the endpoint does not ask for a ranking, leave the sort out. If the transformation grows into several branches with different actions and exit points, a loop may make the control flow easier to inspect than another stream stage would.

**Key points**
- Preserve the difference between the first matches on a page and the first matches in the database.
- Keep external calls and required side effects visible rather than hiding them in `map` or `filter`.
- A downstream limit does not undo earlier I/O or buffering.
- Choose the stream when the pipeline makes the rule, stopping point, and result easier to read.
