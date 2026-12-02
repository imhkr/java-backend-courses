# Parallel Streams

At the end of each billing run, your service checks a snapshot of invoice IDs. The check runs a fixed sequence of arithmetic and bit operations on each ID, then counts how many results match a rule. It reads no database rows and calls no other service. The existing loop is correct, but one thread does all the arithmetic.

You try `parallel()` on the stream. Instead of asking one thread to check the whole array, you let Java divide it into ranges that different threads can check at the same time. Each range produces a count, and Java adds those counts.

The first version does something different: it increments a shared counter from each thread. Some increments overlap, and the reported count falls short. Once you replace the shared counter with a stream operation that counts matches, repeated runs agree with the original loop.

Now there are two questions to answer: did you preserve the meaning of the calculation, and did sharing the work improve the service under its actual load? A single billing run can finish sooner while several simultaneous runs compete for the same processors.

**A parallel stream is a Java stream whose pipeline may process parts of its input concurrently and combine their results when an operation requests an answer.**

## The Problem: Divide the Work Without Sharing the Answer

A stream is a way to describe a computation over elements. Its *source* supplies those elements; here it is a `long[]` of invoice IDs. The array is a snapshot in the practical sense that nobody changes its entries while the calculation runs. Calling `Arrays.stream` does not make a copy or enforce that rule for you.

A *pipeline* is the source followed by the operations you apply. `filter` is an *intermediate operation*: it describes which elements to keep but does not start checking them. `count` is a *terminal operation*: it asks for an answer, drives the computation, and returns a `long`. Calling `parallel()` sets the execution mode for the whole pipeline, not merely for the operations written after it. It does not start threads or submit work on its own.

A *reduction* combines many values into one. Counting matches is a reduction: each range can count independently, and addition combines its answer with the other counts. A *partition* is one such part of the input. The diagram shows a single division to make the arithmetic visible; a real run may divide the ranges further.

```mermaid
flowchart TD
    A["Invoice IDs"] --> B["Split the index range"]
    B --> C["Left range: count 4"]
    B --> D["Right range: count 7"]
    C --> E["Add the counts"]
    D --> E
    E --> F["Total: 11"]
```

1. **Invoice IDs** supplies the array entries. The array stays unchanged until counting finishes.
2. **Split the index range** divides the indexes into nonoverlapping ranges without copying the entries.
3. **Left range: count 4** checks only the left range and accumulates four matches.
4. **Right range: count 7** checks only the right range and accumulates seven matches. Its work does not depend on the left range.
5. **Add the counts** receives both partial answers. Adding them counts every match exactly once, regardless of which range finishes first.
6. **Total: 11** is the answer the caller gets after the reduction completes.

The important split is not just between two ranges. It is between *work* and *ownership*: each part of the computation owns its partial count. No worker needs to ask another worker for permission to increment it. That independence is what makes counting a good fit for parallel execution.

The function passed to `filter` is a *predicate*, a function that returns `true` or `false`. It should be *stateless*: the result for an invoice ID must not depend on another call changing a counter, cache entry, or flag. It must also be *non-interfering*: it must not modify the stream's source while the stream is reading it. A predicate can use a fixed rule or read immutable configuration without violating either condition.

**Key points**
- `parallel()` changes the pipeline's execution mode; the terminal operation drives evaluation.
- Split the input into independent parts and combine their answers rather than sharing a mutable answer.
- A parallel predicate should not depend on invocation order or modify the source.

## Code: Count Matches Without a Shared Counter

Use a sequential implementation as a reference. The example rule below is synthetic: it spends time on deterministic arithmetic so you can compare two execution modes without bringing in a database or an HTTP service. It is not a billing rule or a security check. Both methods use the same predicate, so the only change is execution mode.

```java
package com.example.parallelstreams;

import java.util.Arrays;

public final class InvoiceAudit {
    private InvoiceAudit() {
    }

    public static long countSequential(long[] invoiceIds) {
        return Arrays.stream(invoiceIds)
                .filter(InvoiceAudit::needsReview)
                .count();
    }

    public static long countParallel(long[] invoiceIds) {
        return Arrays.stream(invoiceIds)
                .parallel()
                .filter(InvoiceAudit::needsReview)
                .count();
    }

    public static boolean needsReview(long invoiceId) {
        long mixed = invoiceId;
        for (int round = 0; round < 64; round++) {
            mixed = Long.rotateLeft(mixed ^ (mixed >>> 27), 17)
                    * 0x9E3779B97F4A7C15L;
        }
        return (mixed & 7L) == 0L;
    }
}
```

`Arrays.stream(long[])` gives you a `LongStream`, a stream of primitive `long` values. It does not need to create a `Long` object for every ID just to pass it to the predicate. The predicate uses only its argument and local variables. Java's `long` arithmetic wraps on overflow, which is intentional in this synthetic rule.

Here is the tempting conversion from an imperative loop: move the loop body into `forEach`, an operation that invokes an action for each element. The single-element array lets the lambda change a value through a captured reference. It does not make the operation safe.

```java
package com.example.parallelstreams;

import java.util.Arrays;

public final class RacyInvoiceAudit {
    private RacyInvoiceAudit() {
    }

    public static long count(long[] invoiceIds) {
        long[] matches = {0L};
        Arrays.stream(invoiceIds)
                .parallel()
                .filter(InvoiceAudit::needsReview)
                .forEach(invoiceId -> matches[0]++); // Wrong: shared read, add, write.
        return matches[0];
    }
}
```

```mermaid
sequenceDiagram
    participant First as First worker
    participant Count as Shared count
    participant Second as Second worker
    First->>Count: Read 12
    Second->>Count: Read 12
    First->>Count: Write 13
    Second->>Count: Write 13
```

1. **First worker** reads `12` from **Shared count** as part of its increment.
2. **Second worker** reads the same `12` before **First worker** writes anything.
3. **First worker** writes `13` to **Shared count**, recording its match.
4. **Second worker** writes its own computed `13` to **Shared count**. Two matches were found, but the stored answer increased by only one.

That overlap is a *race*: the answer depends on when the workers perform their reads and writes. The wrong version may pass a small test because the particular overlap never occurs. An `AtomicLong` would make each increment indivisible and fix the lost count, but then each match would still update the same location. With enough simultaneous updates, that location can become a bottleneck. `count()` expresses the calculation without requiring an update to one shared counter per match.

If you need to write a custom reduction, the rules are about math, not thread locks. The *identity* is a value that leaves another value unchanged when combined with it. The operation must also be *associative*: changing the grouping must not change the result. Addition has identity `0` and satisfies `(a + b) + c == a + (b + c)` for `long` arithmetic. Subtraction does not: `(10 - 3) - 2` is `5`, but `10 - (3 - 2)` is `9`. Also, zero fails as a left identity for subtraction. An operation can fail either condition independently.

```java
package com.example.parallelstreams;

import java.util.Arrays;

public final class InvoiceUnits {
    private InvoiceUnits() {
    }

    public static long wrongTotal(long[] units) {
        return Arrays.stream(units)
                .parallel()
                .reduce(0L, (left, right) -> left - right); // Wrong: grouping changes the result.
    }

    public static long total(long[] units) {
        return Arrays.stream(units)
                .parallel()
                .reduce(0L, Long::sum); // Right: zero is neutral and addition is associative.
    }
}
```

For `{10, 3, 2}`, the correct total is `15`. Do not use a particular output from `wrongTotal` as a prediction of how the runtime partitions the array. The reduction violates its contract before any threads get involved. If the domain actually asks for `10 - 3 - 2`, use a sequential calculation that starts from the first value and subtracts the remaining values in order. Likewise, do not assume floating-point addition is associative: rounding can change when the grouping changes. Decide whether your calculation permits that difference before parallelizing it.

**Key points**
- Prefer `filter(...).count()` to `forEach` with a mutable counter.
- An atomic counter can fix correctness while leaving a shared point of contention.
- A parallel `reduce` needs an associative operation. If you use `reduce(identity, op)`, the identity must also satisfy `op(identity, value) == value`.

## Under the Hood

Follow `Arrays.stream(invoiceIds).parallel().filter(InvoiceAudit::needsReview).count()` in the Java 25 JDK. Separate the public contract from the implementation: the stream API defines what results are valid; details such as task sizes and which thread handles a range explain what you can observe in this JDK, not what your code should rely on.

A `Spliterator` is a traverser that can hand off part of its remaining input. The primitive specialization here is `Spliterator.OfLong`. A *sink* receives elements as a pipeline runs; in this case a filter sink forwards only matches to a counting sink. A *task* is a schedulable unit of work, not a thread. `ForkJoinPool` runs tasks on reusable worker threads. `CountedCompleter` is a fork/join task class that supports completion after a set of related tasks reports that it has finished.

```mermaid
sequenceDiagram
    participant App as Caller
    participant Pipe as Pipeline
    participant Root as Root ReduceTask
    participant Suffix as Original spliterator
    participant Prefix as Split-off spliterator
    participant Queue as Common-pool submission queue
    participant Local as Inline child
    participant Forked as Forked child
    App->>Pipe: Build stream, set parallel mode, add filter
    App->>Pipe: Call count
    Pipe->>Root: Invoke root on caller thread
    Root->>Suffix: trySplit()
    Suffix-->>Root: Return prefix spliterator and retain suffix
    Root->>Queue: Fork the prefix child
    par Inline branch
        Root->>Local: Continue inline with the suffix child
        Local->>Suffix: Filter and count the suffix
        Local->>Root: Propagate completion after storing subtotal
    and Forked branch
        Note over Queue,Forked: A pool worker can take and run the queued child
        Forked->>Prefix: Filter and count the prefix
        Forked->>Root: Propagate completion after storing subtotal
    end
    Note over Root: The second completion triggers the merge
    Root-->>Pipe: Return combined count
    Pipe-->>App: Return long result
```

1. **Caller** builds **Pipeline** with the array as its source, sets parallel mode, and appends the filter. No invoice has been checked yet.
2. **Caller** invokes `count` on **Pipeline**, which starts evaluation.
3. **Pipeline** invokes **Root ReduceTask** synchronously on the caller's thread. This example starts on an ordinary application thread, not a fork/join worker.
4. `trySplit()` returns a separate **Split-off spliterator** over the prefix and advances **Original spliterator** to the suffix. Both refer to the same array.
5. The root forks the prefix child into a **Common-pool submission queue**; it does not assign the child to a specific worker.
6. The caller continues inline with the suffix child. A pool worker can take the forked prefix child. Either branch can run first, and both can split further.
7. At a leaf, the task traverses its own range through its filter and counting sinks, stores its subtotal, and calls `tryComplete()`.
8. Whichever child branch propagates completion second triggers the parent's merge. Either execution thread can do the merge.
9. The root invocation returns the combined count to **Pipeline** after the root completes.
10. **Pipeline** returns the primitive `long` to **Caller**.

**Pipeline construction.** `Arrays.stream(long[])` obtains a primitive array spliterator and uses `StreamSupport.longStream` to build a stream head. The array spliterator tracks an array reference, a current index and an upper bound. `AbstractPipeline.parallel()` marks the source stage as parallel. `LongPipeline.filter()` appends a stateless stage holding the predicate. Neither stage queues work. There is no application-startup phase that compiles this pipeline into tasks; the stage objects are built when your method executes.

**Terminal dispatch.** `LongPipeline.count()` supplies a counting terminal operation made by `ReduceOps.makeLongCounting()`. `AbstractPipeline.evaluate()` dispatches to its parallel evaluation path. For a pipeline whose output size is known, `count()` can return the size without traversing the source. Here the filter makes the output size unknown: a range of 100 IDs could contribute anywhere from zero to 100 matches. That is why the counting operation takes the reduction path and invokes a `ReduceOps.ReduceTask`.

**Splitting and scheduling.** `ReduceOps.ReduceTask` builds on `AbstractTask`, which builds on `CountedCompleter`. `AbstractTask.compute()` uses estimated range sizes to decide whether to keep splitting, with a target size informed by the pool's parallelism. `trySplit()` on this array source can split near the middle by changing index bounds. It does not allocate an array for each child. The task forks one side and continues with the other, rather than queuing both and doing no useful work itself. A *leaf* is a task that stops splitting and processes its range directly.

For a call that starts on an ordinary application thread, forked work can go to the common fork/join pool, the JVM-wide pool returned by `ForkJoinPool.commonPool()`. The calling thread can execute part of the work as well. Workers maintain queues of tasks. *Work stealing* means a worker that runs out of tasks can take available work from another worker's queue. That helps when one branch takes longer than another, though splitting cannot help much if one unusually expensive element dominates the whole calculation. There is no one-thread-per-element rule and no guarantee that every run uses more than one thread.

**Traversal and completion.** At a leaf, the reduction creates a counting sink and uses the pipeline helper to wrap it with the filter sink and traverse the source. The sinks are linked so a passing value goes directly from the filter to the counting sink. There is no intermediate array of matching IDs. The counting sink at that leaf has its own count. Completion at an internal task combines the left and right child results. The caller waits for the completed root result, but the individual predicate calls do not all wait on one another.

### See It Yourself

Run this program with a Java 25 JDK. It checks the result against the sequential reference and records the name of the current thread for eight selected IDs. The printing is an observation aid, not part of the invoice calculation and not a way to measure throughput.

```java
package com.example.parallelstreams;

import java.util.Arrays;
import java.util.stream.LongStream;

public final class ParallelStreamTrace {
    private ParallelStreamTrace() {
    }

    public static void main(String[] args) {
        long[] invoiceIds = LongStream.range(0L, 8_192L).toArray();

        long observed = Arrays.stream(invoiceIds)
                .parallel()
                .filter(invoiceId -> {
                    if ((invoiceId & 1_023L) == 0L) {
                        System.out.printf("id=%d thread=%s%n",
                                invoiceId, Thread.currentThread().getName());
                    }
                    return InvoiceAudit.needsReview(invoiceId);
                })
                .count();

        long expected = InvoiceAudit.countSequential(invoiceIds);
        if (observed != expected) {
            throw new AssertionError("Expected " + expected + ", got " + observed);
        }
    }
}
```

```bash
javac -d out InvoiceAudit.java ParallelStreamTrace.java
java -cp out com.example.parallelstreams.ParallelStreamTrace
```

The sampled IDs need not print in ascending order, and each thread shown can process more than one range. If you want to follow the scheduling rather than infer it from the log, attach JDK sources in your debugger and set a breakpoint at `java.util.stream.AbstractTask.compute()`. Inspect the task's spliterator estimate and current thread as you step through a split. Breakpoints and printing both change scheduling, so compare the result, not the time or the exact order of events.

**Key points**
- The pipeline stages are built on the caller's thread; reduction tasks appear at terminal evaluation.
- The array spliterator partitions indexes, and fork/join tasks schedule work on reusable threads.
- Each leaf filters and counts locally; task completion combines partial results.

## Production: Measure the Service, Not Just the Loop

This example is *CPU-bound*: most of its time, by design, goes into computation rather than waiting for another system. A good candidate has enough independent work per element to repay the cost of dividing the input, scheduling tasks, and combining the answers. A large array is not enough by itself. If each element needs only a cheap comparison, the loop can run out of memory bandwidth before it runs out of processor time. More threads then compete to read the same memory subsystem.

The array source helps because it can split cheaply into balanced index ranges. By contrast, a source that computes its next element from the previous one cannot expose arbitrary ranges the same way. For example, the recurrence in `LongStream.iterate(1L, value -> value * 3L + 1L)` has to generate values from earlier values. If you already have independent input values in an array, stream the array directly. Do not copy a large source into an array just to get a better split without measuring the allocation and copy too.

```mermaid
flowchart TD
    A["Audit workload"] --> B{"Mostly arithmetic?"}
    B -->|No| C["Keep I/O separate"]
    B -->|Yes| D{"Enough independent work?"}
    D -->|No| E["Stay sequential"]
    D -->|Yes| F["Compare both under load"]
    F -->|Worthwhile improvement and meets service targets| G["Enable parallel counting"]
    F -->|No worthwhile improvement or misses service targets| E
```

1. **Audit workload** is the real job, including its input sizes and how often it runs alongside other work.
2. **Mostly arithmetic?** distinguishes computation from time spent waiting for a database, network, or other resource.
3. If the answer is no, **Keep I/O separate**: control outstanding requests independently of how you count the results.
4. If the answer is yes, **Enough independent work?** asks whether the source splits well and whether each part has useful computation to do.
5. If the work is too small or too dependent, **Stay sequential** avoids dividing and scheduling it.
6. If the work looks suitable, **Compare both under load** tests the sequential and parallel implementations with realistic data and concurrent callers.
7. If the parallel version gives a worthwhile improvement and still meets service targets, **Enable parallel counting** for the measured workload.
8. If it misses those targets, **Stay sequential** even if the isolated billing run finished sooner.

The common pool is a shared resource, not a capacity reservation for your operation. Imagine the audit starts while several request threads also launch parallel pipelines. Their forked tasks can compete for the same workers. Even operations that do not use that pool still compete for the same processors. Your audit may finish faster in isolation while the service handles fewer requests per second or develops worse *tail latency*, the time taken by the slower requests. Pay particular attention to the 99th percentile, the latency at or below which roughly 99 out of 100 requests complete.

Blocking makes the failure easier to see. If you replace the predicate with a remote call, a worker may wait for a socket instead of processing a ready task. A parallel stream does not automatically enforce the downstream service's request limit or give each request a timeout. Keep the calls in a separate stage with explicit limits and timeouts; only consider a parallel stream for the in-memory calculation after the results arrive. Changing the common pool size changes a shared JVM setting, not the capacity of just your billing operation.

Test correctness first with empty input, one ID, repeated IDs, and a representative snapshot. Then measure representative input sizes, including small ones. If you benchmark just the calculation, warm it up so the JVM has a chance to compile frequently executed code, and consume the answer so the calculation remains relevant to the measurement. Then test the service with the processor limits and concurrent traffic it actually runs under. Compare audit duration, overall requests per second, CPU use, and tail latency. Do not turn a threshold observed on your laptop into a rule for every deployment.

**Key points**
- Good splitting and sufficient work per part matter more than the number of elements alone.
- Ordinary parallel-stream calls can contend for common-pool workers and for CPU time.
- Measure isolated audit duration and service behavior under load before choosing a default.

## What Parallel Streams Are NOT

```mermaid
flowchart TD
    A["Parallel pipeline"] --> B["Caller still waits"]
    A --> C["Side effects can race"]
    A --> D["Ordering can add work"]
```

1. **Parallel pipeline** changes how Java may execute a computation, not what the application is responsible for.
2. **Caller still waits** means a terminal operation returns its answer, not a handle to an operation still in progress.
3. **Side effects can race** means an operation that changes something outside the pipeline can conflict with another invocation.
4. **Ordering can add work** means preserving the order supplied by the source can require extra coordination that an unordered answer does not need.

### Not an Asynchronous API

An *asynchronous* call can return without waiting for the work to finish. If it exposes a result, the caller can obtain it separately. The work may already be finished when the call returns, or it may not have started yet. `InvoiceAudit.countParallel(invoiceIds)` is not asynchronous. Other threads may participate, but the calling thread cannot proceed to its next statement until it gets the count or the operation fails. If the endpoint must acknowledge a request before the audit completes, design that job boundary explicitly. Adding `parallel()` to the endpoint does not create one.

### Not a Thread-Safety Wrapper

A *side effect* is a change outside the calculation's returned value, such as appending to a list, updating a metric, or writing a row. Putting the change in a parallel pipeline does not make it safe. Nor should you assume that thread-confined request state follows the work: a value stored in a `ThreadLocal`, a slot attached to the current thread, is not automatically copied to an existing pool worker. Pass immutable data the predicate needs as ordinary arguments or capture it in the predicate. An exception also does not roll back actions other elements have already performed.

If you need the matching IDs, ask the pipeline to return them. `toArray()` returns a primitive `long[]` and, for the ordered array source here, keeps the matching IDs in source order. It does not require your predicate to append to a shared list.

```java
package com.example.parallelstreams;

import java.util.Arrays;

public final class ReviewIds {
    private ReviewIds() {
    }

    public static long[] find(long[] invoiceIds) {
        return Arrays.stream(invoiceIds)
                .parallel()
                .filter(InvoiceAudit::needsReview)
                .toArray(); // Return the matches instead of mutating a shared list.
    }
}
```

### Not a Promise That Every Action Runs in Source Order

*Encounter order* is the order in which the source presents elements: index zero before index one for an array. The order of a parallel pipeline's predicate calls need not match it. The order promised by the terminal operation is a separate matter. The `toArray()` example preserves encounter order in its result, while parallel `forEach` does not promise to invoke its actions in that order. `forEachOrdered` does preserve the order of its actions; it does not force every upstream predicate to run in encounter order. Enforcing ordered delivery can require waiting for earlier ranges and buffering results from later ones. If all you need is a count, don't turn it into an ordered series of actions.

**Key points**
- Parallel evaluation and asynchronous return are different properties.
- Return data from the pipeline instead of accumulating it through external mutations.
- Source order, execution order, and result order are separate concerns.

## Putting It All Together

Keep the sequential implementation until you have both a correctness check and a reason to switch. For the invoice audit, the sequential implementation is your *reference*: it states the result that the parallel implementation must match. The checks below exercise boundary cases and a larger input. They do not try to make the racy implementation fail, because an intermittent failure is not a reliable test.

```java
package com.example.parallelstreams;

import java.util.stream.LongStream;

public final class InvoiceAuditCheck {
    private InvoiceAuditCheck() {
    }

    public static void main(String[] args) {
        verify(new long[0]);
        verify(new long[] {0L});
        verify(new long[] {0L, 0L, 17L, 17L, -1L});
        verify(LongStream.range(-50_000L, 50_000L).toArray());
    }

    private static void verify(long[] invoiceIds) {
        long expected = InvoiceAudit.countSequential(invoiceIds);
        long actual = InvoiceAudit.countParallel(invoiceIds);
        if (actual != expected) {
            throw new AssertionError("Size " + invoiceIds.length
                    + ": expected " + expected + ", got " + actual);
        }
    }
}
```

```mermaid
flowchart LR
    A["Sequential reference"] --> B["Compare answers"]
    B -->|Different| C["Fix the calculation"]
    C --> B
    B -->|Equal| D["Measure under load"]
    D -->|Worthwhile improvement and meets targets| E["Use parallel"]
    D -->|No worthwhile improvement or misses targets| F["Keep sequential"]
```

1. **Sequential reference** calculates the expected count for the same unchanged input.
2. **Compare answers** runs both implementations on small, repeated, and larger inputs and checks that the counts match.
3. If the answers are **Different**, **Fix the calculation** by checking the predicate, shared state, and reduction rules. Return to **Compare answers** after the fix.
4. If the answers are **Equal**, **Measure under load** uses the actual audit sizes, processor limits, and competing requests. Equal answers are necessary but say nothing about speed.
5. If the improvement is worthwhile and the service still meets its targets, **Use parallel** for the workload you measured. Recheck the choice if the predicate or deployment changes.
6. If the improvement is not worthwhile or the service misses its targets, **Keep sequential**. A faster audit does not justify missing a request-latency target.

The useful change is smaller than the initial experiment suggested. You did not need a lock, a shared counter, or a thread for each invoice. You needed stable input, a predicate whose calls are independent, and a reduction that combines local answers correctly. Parallel execution is then an option you can switch on for a measured workload, not a change to what the audit means.

**Key points**
- Establish a sequential reference and verify that the parallel calculation agrees.
- Test correctness with varied inputs and performance with realistic concurrency.
- Keep the sequential path when parallelism does not improve the outcome that matters.
