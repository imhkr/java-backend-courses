# Fork/Join Framework

Your service receives a batch of four million sensor readings. It needs to add the readings that fall within an accepted range. One thread can scan the array without allocating anything in the loop, but while that thread works, other CPU cores may sit idle.

You try splitting the array into eight fixed ranges. That works when all eight workers start together and run at the same speed. Under load, a worker that finishes early has nothing to do, even if another worker still has a large range left to scan.

Instead, you split the batch into ranges that are smaller than a worker’s full share but large enough to justify scheduling. A worker starts on one range and makes another available. If a different worker runs out of work, it can take that range. If nobody takes it, the original worker can run it itself.

Each range returns its own subtotal. The workers do not update a shared counter, and the caller still receives one `long`. The remaining questions are where the pending ranges live, what waiting actually means, and how much work a range must contain to make the split worthwhile.

**The fork/join framework is Java’s task execution model for splitting work into subtasks, letting idle workers take pending work, and combining completed results.**

## Choose Work That Can Split

A *range* here is a half-open interval: `[from, to)` includes `from` and excludes `to`. Splitting at `middle` gives you `[from, middle)` and `[middle, to)`. No reading belongs to both ranges, and none falls between them.

A *leaf* is a range small enough to scan directly. A *reduction* combines partial results into one result. For this batch, each leaf returns a `long` subtotal, and a parent adds the subtotals from its two children. The result for an empty range is zero.

```mermaid
flowchart TD
    A["Batch 0 to 8"] --> B["Left 0 to 4"]
    A --> C["Right 4 to 8"]
    B --> D["Left subtotal 12"]
    C --> E["Right subtotal 19"]
    D --> F["Batch total 31"]
    E --> F
```
1. **Batch 0 to 8** represents eight readings at indexes `0` through `7`. The split at index `4` assigns every reading to exactly one child.
2. **Left 0 to 4** scans indexes `0` through `3` and returns **Left subtotal 12**.
3. **Right 4 to 8** scans indexes `4` through `7` and returns **Right subtotal 19**. It does not need the left result to do its work.
4. **Batch total 31** combines the two subtotals. The arrows into that box are data dependencies, not a required order of execution.

A *task* describes a unit of work. A *worker* is a thread that executes tasks. A `ForkJoinPool` manages workers and their queues. Its *target parallelism* is the number of genuinely concurrent workers it aims to have available for work; it is not a promise that every run uses exactly that many threads.

The task tree is not a thread tree. When you split a range, you create work, not two threads. That distinction lets you create more ranges than workers, giving a worker with no local work a chance to take a range another worker has not started. Taking work this way is called *work stealing*.

Start with independence, not with the API. The input array must not change while workers read it. Each leaf can use a local accumulator because it reads a disjoint range and returns a value. Addition also lets you regroup the partial results without changing the answer. For this example, a `long` can hold the sum of any possible Java `int[]`.

The same shape does not automatically work for “find the first reading that triggered an alarm,” where *first* means earliest array index. A later range might finish first. You would need to combine results by index rather than by completion order. When you cannot state what a partial result means or how to combine two of them, keep the sequential loop until you can.

**Key points**
- Split ranges without gaps or overlap, and give every leaf a precise result.
- Create tasks to expose work; a split does not create threads.
- Make the combination rule correct regardless of which child finishes first.

## Write the Task and Own the Pool

`ForkJoinTask<V>` represents work that completes with a result of type `V`. Extend `RecursiveTask<V>` to return a value from `compute()`. The related `RecursiveAction` is for work with no returned value, such as updating disjoint slices of an output array.

In the sum task, `fork()` makes one child available for execution, and `join()` returns that child’s completed result. Call `compute()` directly for the other child. That call is an ordinary Java call: the current worker takes useful work immediately rather than queueing both children and then trying to retrieve one.

```mermaid
flowchart TD
    A["Inspect range"] --> B{"At or below leaf size?"}
    B -->|Yes| C["Scan range"]
    B -->|No| D["Fork left"]
    D --> E["Compute right"]
    E --> F["Join left"]
    F --> G["Add subtotals"]
```
1. **Inspect range** computes how many indexes belong to the current task.
2. **At or below leaf size?** decides whether there is enough work to justify a split. The **Yes** branch goes to **Scan range**, which returns a subtotal without scheduling another task.
3. The **No** branch goes to **Fork left**, which offers the left range to the pool.
4. **Compute right** processes the right range on the current thread. That call may split again if the range is still large.
5. **Join left** obtains the left subtotal. The left task may already be done, may still be queued, or may be running on another worker.
6. **Add subtotals** returns the result for the original range. The scan path already has a result and does not need this step.

Put each public type in its own file. The task stays package-private so callers enter through the component that owns the pool.

```java
package com.example.forkjoin;

import java.util.concurrent.RecursiveTask;

final class AcceptedSumTask extends RecursiveTask<Long> {
    private final int[] readings;
    private final int from;
    private final int to;
    private final int leafSize;

    AcceptedSumTask(int[] readings, int from, int to, int leafSize) {
        this.readings = readings;
        this.from = from;
        this.to = to;
        this.leafSize = leafSize;
    }

    @Override
    protected Long compute() {
        int length = to - from;
        if (length <= leafSize) {
            return scan(readings, from, to);
        }

        int middle = from + (length >>> 1);
        var left = new AcceptedSumTask(readings, from, middle, leafSize);
        var right = new AcceptedSumTask(readings, middle, to, leafSize);

        left.fork(); // Make one child available to another worker.
        long rightTotal = right.compute();
        return left.join() + rightTotal;
    }

    static long scan(int[] readings, int from, int to) {
        long total = 0;
        for (int index = from; index < to; index++) {
            int reading = readings[index];
            if (reading >= 0 && reading <= 10_000) {
                total += reading;
            }
        }
        return total;
    }
}
```

The pool has an application lifetime, not a request lifetime. `AcceptedReadingSums` creates the pool, accepts a target parallelism and leaf size through its constructor, and closes the pool when the owner closes the component. `pool.invoke(task)` submits the root to this particular pool and waits for the result. The sequential baseline uses the same scan so you can compare execution strategies without comparing two different filters.

```java
package com.example.forkjoin;

import java.util.Objects;
import java.util.concurrent.ForkJoinPool;

public final class AcceptedReadingSums implements AutoCloseable {
    private final ForkJoinPool pool;
    private final int leafSize;

    public AcceptedReadingSums(int parallelism, int leafSize) {
        if (leafSize < 1) {
            throw new IllegalArgumentException("leafSize must be positive");
        }
        this.pool = new ForkJoinPool(parallelism);
        this.leafSize = leafSize;
    }

    public long sum(int[] readings) {
        Objects.requireNonNull(readings, "readings");
        if (readings.length <= leafSize) {
            return AcceptedSumTask.scan(readings, 0, readings.length);
        }
        return pool.invoke(
                new AcceptedSumTask(readings, 0, readings.length, leafSize));
    }

    public static long sequentialSum(int[] readings) {
        Objects.requireNonNull(readings, "readings");
        return AcceptedSumTask.scan(readings, 0, readings.length);
    }

    @Override
    public void close() {
        pool.close();
    }
}
```

A final array reference does not make its elements immutable. For this API, the caller retains ownership and must not write to the array while `sum` is using it. If a producer keeps reusing the buffer, arrange an ownership handoff or take a stable snapshot before calling `sum`. A copy costs memory and a full pass over the data; make that cost visible at the boundary where it is needed.

The demo deliberately uses a tiny leaf size to exercise the tree. It checks the answer against both a known total and the sequential implementation. Neither `4` nor `2` here is a production tuning recommendation.

```java
package com.example.forkjoin;

public final class AcceptedSumDemo {
    private AcceptedSumDemo() {
    }

    public static void main(String[] args) {
        int[] readings = {7, -4, 5, 10_001, 9, 10, -1, 0};

        try (var sums = new AcceptedReadingSums(2, 4)) {
            long actual = sums.sum(readings);
            long expected = AcceptedReadingSums.sequentialSum(readings);
            if (actual != 31L || actual != expected) {
                throw new IllegalStateException("Unexpected subtotal: " + actual);
            }
            System.out.println(actual);
        }
    }
}
```

Closing the pool at the end of this program is correct because the program owns it. In a server, close it during application shutdown, after stopping admission of new batches. `close()` on this dedicated pool waits for termination; it is not a way to impose a per-batch deadline on running code.

**Key points**
- Use `RecursiveTask<V>` for a returned result and `RecursiveAction` for no returned result.
- Fork one child, compute the other directly, and join the forked child.
- Reuse an application-owned pool and keep input stable until the work finishes.

## Under the Hood

Constructing the component creates the `ForkJoinPool` object and sets its target parallelism. It does not prebuild the tree or start every configured worker. Pool workers are `ForkJoinWorkerThread` instances started as the pool needs them. The task tree grows at run time: each non-leaf `compute()` constructs just its two children.

Here is one possible run. **A** and **B** are workers in the dedicated pool. The diagram shows a steal that succeeds; it is not a claim about what every invocation does.

```mermaid
sequenceDiagram
    participant Call as Caller
    participant Pool as Pool
    participant A as Worker A
    participant Queue as Worker A's deque
    participant B as Worker B
    participant Left as Left task
    Call->>Pool: invoke root
    Pool->>Pool: enqueue root submission
    A->>Pool: take queued root
    A->>Queue: fork left onto local deque
    A->>A: start computing right directly
    B->>Queue: steal queued left
    B->>B: start computing left
    A->>A: right computation returns
    A->>Left: join left task
    B->>Left: finish left task with its subtotal
    Left-->>A: join returns left subtotal
    A->>A: add subtotals and complete root
    Pool-->>Call: invoke returns root subtotal
```
1. **Caller** invokes the root on **Pool**. For a caller outside that pool, the root enters through the pool’s submission path rather than a worker’s local queue.
2. **Worker A** takes the root and starts executing it. **Pool** makes tasks available and activates workers as needed; it does not assign a thread to every range.
3. **Worker A** calls `fork()` on the left task, placing it on its local queue. The left task is now eligible to run.
4. **Worker A** calls `compute()` on the right task, so it keeps doing useful work without queueing that task.
5. **Worker B**, looking for work, steals the pending left task from **Worker A**’s queue and computes it. It takes a task that has not started; it does not interrupt A or move a running computation.
6. After the right computation returns normally, **Worker A** calls `left.join()` whether or not the left task is ready. In this run the left task is still unfinished, so the pool can try to help advance work before A waits.
7. **Worker B** completes the left task, making the result available to **Worker A**. A adds the subtotals and completes the root. **Caller** can then obtain the root result from `invoke`.

The queues explain why the fork order matters. A *deque*, or double-ended queue, supports taking an element from either end. In the default scheduling mode of this pool, an owner normally takes its newest local work, while a thief tries to take older work from the opposite end. The JDK implementation stores queued tasks in array-backed work queues and coordinates access to the entries between threads. This is not a general-purpose deque you can access from application code.

Newer local tasks often represent smaller ranges near the owner’s current recursive call. An older task in this example is often a larger range forked closer to the root. Stealing one large range can give **Worker B** work to do for a while, and B can produce its own pending work by splitting it. This is a consequence of how the example forks, not a pool guarantee that the oldest task always costs the most.

The call into user code goes through the task type. The pool executes a `ForkJoinTask`; for a `RecursiveTask`, its `exec()` method calls `compute()` and stores the returned value. On normal completion, the task publishes its completed state. An observer that joins the task can then read the result. A thrown exception instead completes the task exceptionally, and the caller receives the failure rather than a subtotal.

The direct `right.compute()` call takes a different path. It does not go through `exec()` for that right-hand object, so it does not mark that object complete. Its result exists as the local variable `rightTotal`. Do not later call `right.join()` on the assumption that the direct call completed the task as far as the pool is concerned.

A join does not always park a worker. To *park* means to suspend execution until the thread can wake and check its condition again. If the left task is already complete, the join can return its result. If the task is still at the accessible end of the owner’s queue, the joining worker can remove and run it. If another worker took it, the pool can try to execute work that helps the dependency finish. When it cannot make useful progress, it can arrange for the joining worker to wait and may compensate by making another worker available. Compensation has limits and is not needed on the fast path.

Completion is also a memory boundary. The documented *happens-before* relationship means actions before `fork()` are visible to the forked task, and actions performed by that task are visible after a successful `join()`. That is why this code does not need an extra lock for the left subtotal. It does not make simultaneous writes to the input array safe.

### See It Yourself

Run `AcceptedSumDemo` once to check the result. Then use a larger input and place a debugger breakpoint in `AcceptedSumTask.compute()`. Inspect `Thread.currentThread().getName()`, `from`, and `to` to see which workers enter which ranges. A debugger changes the timing, so use it to check call order and ownership, not to estimate speed.

Place a second breakpoint in `java.util.concurrent.RecursiveTask.exec()` with JDK sources attached. A scheduled task enters `compute()` through `exec()`; a direct right-child call enters `compute()` from its parent’s `compute()`. When examining a running pool, `getStealCount()` provides an estimate of steals, not a chronological trace. Take the reading while the pool is idle for a more representative total.

**Key points**
- The owner normally takes newer local tasks; a thief looks for older pending tasks.
- A direct `compute()` returns a value without completing that task object.
- A join observes completion and may run work before it has to wait.

## Tune for Load, Not for the Demo

*Granularity* is the amount of useful work in one leaf. If leaves are too small, allocating tasks, scheduling them, and joining them can cost more than the loop. If leaves are too large, there may be too few runnable ranges to occupy the workers, or one slow range may determine when the whole batch finishes.

A common wrong turn is to recurse down to one item because it looks like the simplest stopping rule. It is correct for this sum, but it turns cheap arithmetic into work for the scheduler. It also allocates both children at each split, even though only one is queued.

```java
package com.example.forkjoin;

import java.util.concurrent.RecursiveTask;

final class SingleReadingTask extends RecursiveTask<Long> {
    private final int[] readings;
    private final int from;
    private final int to;

    SingleReadingTask(int[] readings, int from, int to) {
        this.readings = readings;
        this.from = from;
        this.to = to;
    }

    @Override
    protected Long compute() {
        int length = to - from;
        if (length <= 1) { // Wrong granularity for a cheap scan.
            return AcceptedSumTask.scan(readings, from, to);
        }

        int middle = from + (length >>> 1);
        var left = new SingleReadingTask(readings, from, middle);
        var right = new SingleReadingTask(readings, middle, to);
        left.fork();
        long rightTotal = right.compute();
        return left.join() + rightTotal;
    }
}
```

The correction is the `length <= leafSize` check in `AcceptedSumTask`: one leaf runs an entire loop and returns one subtotal. `RecursiveTask<Long>` still boxes its result as a `Long`, but it does not need to do so for each accepted reading. The check in `AcceptedReadingSums.sum()` goes further: when the entire input already fits in one leaf, it avoids submitting a task at all.

```mermaid
flowchart TD
    A["Measure concurrent batches"] --> B{"Parallel path meets latency target?"}
    B -->|Yes| C["Check cost and keep if worthwhile"]
    B -->|No| D{"What limits progress?"}
    D -->|Scheduling cost| E["Try larger leaves"]
    D -->|Idle workers| F["Check for smaller leaves"]
    D -->|CPU or memory limit| G["Compare fewer workers or sequential"]
```
1. **Measure concurrent batches** means testing realistic sizes and arrival patterns against the sequential baseline, not just timing one warmed-up invocation.
2. **Parallel path meets latency target?** asks whether the full request does what the service needs. On **Yes**, **Check cost and keep if worthwhile**: check throughput, CPU use, and allocation before accepting the trade.
3. On **No**, **What limits progress?** separates different diagnoses so a single tuning knob is not used for every failure.
4. On **Scheduling cost**, **Try larger leaves** to reduce allocations and queue activity. Repeat the same load test after the change.
5. On **Idle workers**, **Check for smaller leaves** when there is still a large amount of unsplit, independent CPU work. Idle workers alone are not evidence that more tasks will help.
6. On **CPU or memory limit**, **Compare fewer workers or sequential**. More runnable tasks cannot produce more CPU capacity or make memory deliver data faster.

For this scan, memory bandwidth is a plausible limit: each worker streams through an array while doing little arithmetic per element. As workers compete to read from memory, adding workers can stop improving throughput before you exhaust the available cores. Other CPU-heavy work in the same process changes the result again. A dedicated pool isolates the queue from unrelated tasks, not the physical CPU or memory.

Concurrency across requests also changes the calculation. If the server already has enough independent requests to occupy its cores, each request running a sequential scan may be the better choice. Parallelizing each request can reduce the time for one batch in isolation and worsen *tail latency*, the time experienced by the slowest requests, under load.

Control *admission*: decide how many batches may enter before they create more queued work. A pool with target parallelism `4` does not mean “accept at most four batches.” In this implementation, excess callers can wait in `invoke` while their root tasks and input arrays remain reachable. If your service has an admission limit, apply it before submitting roots and, where possible, before buffering full inputs.

A failing child is another production concern. `join()` reports its exceptional completion; it does not cancel sibling work. In this pattern, if the direct right computation throws before reaching `left.join()`, the already-forked left task may still run. Even though the leftover task only reads, it can race with a caller that reuses the array after `sum()` throws. Keep the array stable until all forked readers have finished, or give the computation a private snapshot. It is not an acceptable rollback strategy for a task that sends messages or writes data. Keep `compute()` free of side effects unless you have designed what a partial failure means.

**Key points**
- Measure leaf size with representative concurrent load and the same sequential baseline.
- Separate scheduling overhead from CPU saturation, memory bandwidth, and lack of ready work.
- Bound incoming batches separately; target parallelism is not admission control.
- Treat failure reporting and stopping sibling work as separate concerns.

## What Fork/Join Is NOT

The same code can accidentally use the wrong pool, park its workers on external work, or tie every worker to a dependency that cannot finish. These are different mistakes and need different fixes.

```mermaid
flowchart TD
    A["Proposed task"] --> B{"What must it do?"}
    B -->|Scan stable slices| C["Use an explicit CPU pool"]
    B -->|Wait for external data| D["Separate the I/O stage"]
    B -->|Wait on a parent or lock| E["Redesign dependencies"]
```
1. **Proposed task** is the code you are considering putting into `compute()`, not the request as a whole.
2. **What must it do?** asks what allows the task to finish. The answer matters more than whether the code fits inside a `RecursiveTask`.
3. For **Scan stable slices**, **Use an explicit CPU pool** if measurements justify parallelism. Each leaf can finish with the data it already has.
4. For **Wait for external data**, **Separate the I/O stage**. Fetch the inputs with an execution policy chosen for waiting, then hand the CPU stage stable data.
5. For **Wait on a parent or lock**, **Redesign dependencies**. Rearrange the work so children can finish without depending on a waiting ancestor or on a lock it holds.

### Not an Implicit Private Pool

`fork()` called from a fork/join worker uses that worker’s pool. Called from an ordinary thread, it uses the *common pool*, a shared, process-wide `ForkJoinPool`. A task object does not remember which pool you intended to use because you constructed it next to that pool.

```java
package com.example.forkjoin;

import java.util.concurrent.ForkJoinPool;

final class PoolEntryExamples {
    private PoolEntryExamples() {
    }

    static long implicitPoolFromRequestThread(int[] readings) {
        var root = new AcceptedSumTask(readings, 0, readings.length, 16_384);
        return root.fork().join(); // Wrong if the caller expects a private pool.
    }

    static long explicitPool(ForkJoinPool pool, int[] readings) {
        var root = new AcceptedSumTask(readings, 0, readings.length, 16_384);
        return pool.invoke(root); // Enter through the pool the caller supplied.
    }
}
```

The implicit version can produce the right sum while sharing queue and worker capacity you intended to isolate. The explicit version names the pool at the entry point; the nested forks then occur from its workers. The leaf size here is an illustrative value, not a default.

### Not an Executor for Routine Blocking I/O

*Blocking I/O* waits for an external operation, such as a socket read or database query. Put one of those inside every leaf and workers that should be scanning will instead sit waiting for responses. The pool can help with joins because it knows about task dependencies. It cannot in general infer that an ordinary library call is about to block.

`ForkJoinPool.ManagedBlocker` lets code tell the pool about a blocking operation: `isReleasable()` checks whether waiting can be avoided, and `block()` performs the wait when needed. `ForkJoinPool.managedBlock(...)` gives the pool a chance to compensate when called from one of its workers. It does not guarantee a replacement worker, cap remote concurrency, or enforce an I/O deadline. Do not use it to turn this CPU pool into an I/O pool.

A cleaner boundary for the example is to finish loading a batch before calling `sum`. You can still overlap loading one batch and scanning another, but then the number of batches in flight and the lifetime of their buffers need explicit limits.

### Not a Cure for Deadlock

A *deadlock* occurs when work cannot progress because its participants are waiting on each other. Work stealing cannot fix a child joining its parent while that parent joins the child. There is no ready task that can satisfy the cycle. Adding workers does not change that.

The same dependency can hide in a lock. In the bad version below, the parent holds a monitor, the lock used by `synchronized`, across a join. If another worker takes the child and stops at that monitor, the parent waits for the child while the child waits for the parent. If the parent runs the child itself, the same thread can reenter the monitor and the code may appear to work. That is what makes the mistake easy to miss in a small test.

```java
package com.example.forkjoin;

import java.util.concurrent.RecursiveTask;

final class MonitorJoinExamples {
    private int offset;

    synchronized void setOffset(int offset) {
        this.offset = offset;
    }

    long sumWithMonitorHeld(int[] readings) {
        synchronized (this) {
            var child = new RecursiveTask<Long>() {
                @Override
                protected Long compute() {
                    return sumWithCurrentOffset(readings);
                }
            };
            child.fork();
            return child.join(); // Wrong: a stolen child needs this monitor.
        }
    }

    long sumWithSnapshot(int[] readings) {
        int snapshot;
        synchronized (this) {
            snapshot = offset;
        }
        var child = new RecursiveTask<Long>() {
            @Override
            protected Long compute() {
                return AcceptedSumTask.scan(readings, 0, readings.length)
                        + snapshot;
            }
        };
        child.fork();
        return child.join(); // The child no longer needs the parent's monitor.
    }

    private synchronized long sumWithCurrentOffset(int[] readings) {
        return AcceptedSumTask.scan(readings, 0, readings.length) + offset;
    }
}
```

These two methods illustrate a dependency, not a reason to fork a single leaf. Assume a parent is already running in its chosen pool. The correction takes a *snapshot*, a stable copy of the scalar offset, and releases the monitor before forking. This also defines what the result means if the offset changes during a scan: use the value captured for that scan. If the business rule requires a different meaning, redesign the operation rather than holding the lock across the join.

**Key points**
- Enter through `pool.invoke()` when pool ownership matters.
- Separate routine I/O waits from the CPU work that consumes their results.
- Join only toward independent subtasks, and do not hold locks those subtasks need.

## Putting It All Together

For the readings service, keep the sequential loop first. It is a useful baseline and an efficient path for small arrays. Add fork/join where the input can be split without copying, the leaves can run without external waits, and reducing the time for one batch is valuable under representative load.

```mermaid
flowchart LR
    A["Admit batch and keep input stable until all readers finish"] --> B{"Fits in one leaf?"}
    B -->|Yes| C["Scan on caller"]
    B -->|No| D["Invoke on owned pool"]
    D --> E["Split scan and join"]
    C --> F["Return one total"]
    E --> F
```
1. Admit the batch only if the service can keep the array stable until all readers have finished, including any forked readers that outlive a failed `sum()` call. The diagram shows the successful paths.
2. **Fits in one leaf?** compares the array length with the configured leaf size. On **Yes**, **Scan on caller** runs the ordinary loop without submitting a task.
3. On **No**, **Invoke on owned pool** submits the root to the selected pool and waits for its completion.
4. **Split scan and join** lets workers take pending ranges, scan leaves, and combine subtotals. Each parent waits only for work that can finish without it.
5. **Return one total** delivers the same value on either path. Scheduling changes how the sum is computed, not what it means.

Test the boundary where the control flow changes: an empty array, exactly one leaf, one reading over the leaf limit, and a larger odd-length array. Include readings `-1`, `0`, `10_000`, and `10_001` so the acceptance boundaries are covered. Compare against `sequentialSum` rather than asserting a particular worker or number of steals. A correct run with no steals is still correct.

Then test the reason you introduced the pool. Compare request latency, throughput, and allocation at the same input sizes and concurrent batch counts. If the parallel path does not improve the metric that matters without making another unacceptable, remove it. Fork/join is worth keeping when exposing independent work buys more than scheduling it costs.

**Key points**
- Keep a sequential implementation as both a small-input path and a correctness reference.
- Test results across split boundaries, not the scheduler’s choices.
- Keep fork/join only when it earns its cost under production-like load.
