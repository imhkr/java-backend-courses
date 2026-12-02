# Executors and Thread Pools

Your checkout service needs a shipping quote before it can show an order total. The carrier answers quickly most of the time, so the first version calls it directly. Then the carrier slows down, and requests that have nothing to do with shipping start waiting too.

You move quote calls to a fixed pool: a group of reusable threads dedicated to that work. That caps the number of calls running at once. It doesn't cap the number waiting to run. When the carrier slows down again, the service accepts quotes it won't start until after the customer has gone.

In the next version, you give the quote pool eight workers and 32 waiting slots. If both are full, the next submission fails immediately. The checkout handler can report that live quotes are unavailable instead of promising work the service has no room to do.

You also separate two decisions that are easy to confuse: how long checkout waits for a quote, and how long a quote is allowed to occupy a worker. A limit on the first doesn't automatically enforce the second.

**An executor is a task submission interface that separates what work to run from how and when that work runs.**

## Decide What the Pool Owns

A task is a unit of work. In Java, a `Runnable` runs without returning a value, while a `Callable<V>` returns a value of type `V` and can throw a checked exception. A *worker* is a thread the pool uses to run tasks. A *queue* holds accepted tasks that are waiting for a worker. These are different things: a queue entry retains work and its inputs, but it doesn't give that work a thread.

The `Executor` interface has one operation, `execute(Runnable)`. It doesn't promise that the task runs on another thread. `ExecutorService` adds operations for submitting work, tracking results, and shutting down. A `Future<V>` is the handle returned by `submit`: you can wait for a result, inspect whether it is done, or request cancellation.

```mermaid
flowchart LR
    Checkout["Checkout"] --> Submit["Quote submission"]
    Submit --> Room{"Room to accept?"}
    Room -->|Yes| Accepted["Accepted quote"]
    Room -->|No| Rejected["Immediate rejection"]
    Accepted -->|Callable runs| Worker["Quote worker"]
    Accepted -->|Cancellation prevents the call from starting| Cancelled["Cancelled future"]
    Worker -->|Completes without cancellation| Result["Quote value or task failure"]
    Worker -->|Future is cancelled during the call| Cancelled
```

1. **Checkout** makes a **Quote submission**, handing off the carrier call rather than choosing a thread.
2. **Room to accept?** asks whether the configured pool can give the task to a worker or hold it in the queue.
3. The yes branch produces an **Accepted quote**: the task has a place to run or wait, but acceptance does not guarantee that the call runs.
4. The no branch produces **Immediate rejection**. In this design, checkout gets an exception during submission and can choose a fallback.
5. A **Quote worker** can run the callable as its first task or after taking the wrapper from the queue. If the future is cancelled while still queued, the callable does not run.
6. Checkout observes a **Quote value or task failure**, or a **Cancelled future**, through the task's `Future`. Cancelling the future during the call does not guarantee the call stops.

Decide what you are protecting before you choose a pool size. For work that spends most of its time computing, more runnable threads than the processor can use may just compete for time. Quote calls mostly wait for a remote service. For them, the useful limit may come from how many concurrent calls the carrier and your HTTP client can handle, not from the number of processors.

Eight workers bound simultaneous carrier calls **only if each task makes one call at a time and stays on its worker until that call returns**. If a task launches asynchronous requests and returns immediately, the worker is free to launch more. In that design, enforce the limit around the lifetime of each request, not around the code that starts it.

The 32 waiting slots serve a different purpose: they absorb a small burst at the cost of delay. If all eight workers stay occupied and each call takes about 200 milliseconds, a task at the back of a full 32-entry queue might wait roughly four batches, or 800 milliseconds, before it starts. That's an illustration, not a latency guarantee. If checkout gives up after 300 milliseconds, even a bounded queue can be too deep.

**Key points**
- A worker limit caps execution; a queue limit caps waiting work.
- Submission, execution, and result collection are separate events.
- Choose worker and queue limits for the resource and response deadline you need to protect.

## Build a Pool With Explicit Limits

The tempting implementation is `Executors.newFixedThreadPool(8)`. It fixes the worker count but uses a `LinkedBlockingQueue` whose default capacity is `Integer.MAX_VALUE`. That's effectively unbounded for a service that will run out of useful time or memory long before reaching that count. The factory is reasonable when another part of the application already bounds submissions; it isn't an overload policy for checkout traffic.

Save each public type in its own file named after the type. The examples use the Java standard library only.

```java
package com.example.executors;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class UnboundedQuotePool {
    private UnboundedQuotePool() {
    }

    public static ExecutorService create() {
        return Executors.newFixedThreadPool(8); // Limits workers, not waiting quotes.
    }
}
```

A `ThreadPoolExecutor` lets you specify the worker counts, the queue, how threads are created, and what happens when submission fails. The *core size* is the threshold below which submission tries to start a worker before queuing. The *maximum size* is the ceiling on workers. Setting both to eight makes the pool fixed-size; it doesn't start all eight threads at construction.

```java
package com.example.executors;

import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

public final class QuotePool {
    private QuotePool() {
    }

    public static ThreadPoolExecutor create() {
        return new ThreadPoolExecutor(
                8,
                8,
                0L,
                TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(32), // Bound waiting work independently.
                Thread.ofPlatform().name("carrier-quote-", 0).factory(),
                new ThreadPoolExecutor.AbortPolicy()); // Fail at the submission site.
    }
}
```

A *platform thread* is a Java thread backed by an operating-system thread. The factory names these workers `carrier-quote-0`, `carrier-quote-1`, and so on, so you can identify them in a thread dump. The keep-alive value controls how long workers eligible for idle expiry can wait. Here there are no workers above the core size, and core workers don't time out by default, so the zero value doesn't retire idle workers.

```mermaid
flowchart TD
    Task["New task"] --> Core{"Fewer than eight workers?"}
    Core -->|Yes| Start["Try to start a worker"]
    Core -->|No| Queue{"Queue accepts task?"}
    Queue -->|Yes| Wait["Wait for a worker"]
    Queue -->|No| Reject["Reject submission"]
```

1. A **New task** arrives while the pool is running. **Fewer than eight workers?** checks the number of workers, not the number currently busy.
2. On yes, **Try to start a worker** gives that worker the new task directly if the attempt succeeds. This is how the pool grows from zero toward eight.
3. On no, **Queue accepts task?** tries to add the task without waiting for a slot. This picture shows the normal path with a running pool and no concurrent change to the worker count.
4. On yes, **Wait for a worker** means the task waits in the queue until a worker takes it. If a worker is already idle, that wait can be brief.
5. On no, **Reject submission** applies here because the pool is already at its maximum of eight. `AbortPolicy` throws `RejectedExecutionException` in the submitting thread.

The order matters when core and maximum sizes differ. A pool configured with a core size of four, a maximum of 16, and a queue of 100 tries to start up to four workers first. Once it has four, it tries the queue before trying to add a fifth. Increasing only the maximum doesn't make that pool start more workers while the queue keeps accepting tasks.

**Key points**
- `newFixedThreadPool` doesn't give an application a practical queue bound.
- `ThreadPoolExecutor` normally tries core workers, then the queue, then growth up to the maximum.
- `AbortPolicy` makes saturation visible to the code that submits work.

## Under the Hood

Follow `pool.submit(carrierCall)` for a `Callable<Integer>` that returns a quote in cents. The important distinction is between the thread submitting the call and the worker running it. In this example, the checkout thread can move directly from `submit` to `Future.get`, but the carrier call itself runs on a different thread.

```mermaid
sequenceDiagram
    participant C as Checkout
    participant P as Pool
    participant Q as Queue
    participant W as Worker
    participant F as FutureTask
    C->>P: submit carrierCall
    P->>F: Create task wrapper
    P->>Q: Offer wrapper
    Q-->>P: Accepted
    P-->>C: Return future
    C->>F: get
    W->>Q: Take wrapper
    Q-->>W: Return wrapper
    W->>F: run
    F->>F: Call and record outcome
    F-->>C: Release waiting caller
```

1. **Checkout** calls `submit carrierCall` on **Pool**. The pool inherits that implementation from `AbstractExecutorService`.
2. **Pool** creates a **FutureTask** wrapper through `newTaskFor`. The wrapper implements both `Runnable`, for the worker, and `Future`, for checkout.
3. **Pool** offers the wrapper to **Queue** through `ThreadPoolExecutor.execute`. This example already has eight workers, so it tries the queue.
4. **Queue** reports that it accepted the wrapper. **Pool** rechecks its state before finishing submission because shutdown or worker exit may have raced with the offer.
5. **Pool** returns the **FutureTask** to **Checkout** as a `Future`. The same object is now available to the caller and to the execution machinery.
6. **Checkout** calls `get` on **FutureTask**. In the ordering shown, the task is not done, so checkout waits.
7. **Worker** takes the wrapper from **Queue**. A worker doesn't need to wait for checkout to call `get`; this ordering just illustrates a caller that waits first.
8. **Queue** returns the wrapper to **Worker** and frees a waiting slot. That slot can now accept a new task even though this one isn't done.
9. **Worker** calls `run` on **FutureTask**.
10. **FutureTask** calls the carrier callable on **Worker** and records the returned value or the thrown failure.
11. **FutureTask** releases the waiting **Checkout** thread. `get` returns the value or throws `ExecutionException` with the task failure as its cause.

### What Exists Before the First Submission

`QuotePool.create()` allocates the executor and its `ArrayBlockingQueue`. The queue stores entries in a fixed-size array with separate positions for insertion and removal. It uses a lock to coordinate access and conditions, which let threads wait for a state change, to signal that the queue is no longer empty or no longer full. The pool uses `offer` to submit without waiting for room; an idle core worker can block in `take` until work arrives.

In OpenJDK 25, `ThreadPoolExecutor` stores its run state and worker count together in an atomic integer named `ctl`. Reading them together lets it reason about whether it can add a worker without pairing a state from one moment with a count from another. A separate main lock protects the set of `Worker` objects and related bookkeeping. Constructing the executor creates no worker threads here; if you need to start them before traffic, `prestartAllCoreThreads()` is an explicit choice.

### Admission Is Checked Twice

`execute` first tries `addWorker` with the new task if the worker count is below the core size. If the new worker is started, the task is its first task and never enters the queue. Otherwise, while the pool is running, `execute` tries to enqueue the task. If queuing fails, `execute` tries to add a worker up to the maximum and rejects the task if that also fails.

An enqueue can succeed just as shutdown starts. After a successful offer, `execute` reads the pool state again. If the pool is no longer running and it can still remove the task from the queue, it rejects that task. If a worker has already taken it, removal fails; that task is no longer waiting in the queue. If the task was not removed and rejected and the rechecked worker count is zero, `execute` attempts to start a worker without a first task so it can take work from the queue.

### Execution and Result Publication

An OpenJDK `Worker` holds its thread and an optional first task. The thread starts the worker, which enters `ThreadPoolExecutor.runWorker`. After any first task, the loop calls `getTask` to get more work. For an idle core worker in this configuration, `getTask` waits in the queue's `take`. A thread can therefore look idle in a dump without being stuck or consuming a processor.

`FutureTask` separates running the callable from delivering the outcome. It stores the value or exception, changes its completion state, and wakes waiting callers. OpenJDK uses `LockSupport.park` and `unpark` for that waiting and notification. If checkout arrives after completion, it can get the result without parking. A submitted task's failure is stored in the `Future`; simply submitting it and throwing away the handle can leave the failure unnoticed.

There is also a visibility guarantee. Actions in the submitting thread before submission *happen-before* actions in the task: Java guarantees the necessary ordering and visibility across that handoff. Actions performed by the asynchronous computation, in turn, happen-before actions after the corresponding `Future.get`. That does not make a mutable input safe to edit while the task uses it. Pass a stable snapshot or coordinate later writes separately.

### See It Yourself

This program waits until one worker has entered its task, submits a second task, and checks the queue while the first worker is still occupied. A `CountDownLatch` is a gate: `await` waits for its count to reach zero, and `countDown` lowers the count. The extra timed gate keeps the process alive long enough to inspect it.

```java
package com.example.executors;

import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

public final class PoolWalkthrough {
    public static void main(String[] args) throws Exception {
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try (var pool = new ThreadPoolExecutor(
                1, 1, 0L, TimeUnit.SECONDS, new ArrayBlockingQueue<>(1),
                Thread.ofPlatform().name("quote-demo-", 0).factory())) {
            Future<Integer> first = pool.submit(() -> {
                entered.countDown();
                release.await();
                return 1799;
            });
            try {
                entered.await();
                Future<Integer> second = pool.submit(() -> 2199);
                System.out.printf("pid=%d queued=%d%n",
                        ProcessHandle.current().pid(), pool.getQueue().size());
                new CountDownLatch(1).await(30, TimeUnit.SECONDS); // Inspect the worker now.
                release.countDown();
                System.out.println(first.get() + ", " + second.get());
            } finally {
                release.countDown();
            }
        }
    }
}
```

Compile with `javac -d out PoolWalkthrough.java` and run `java -cp out com.example.executors.PoolWalkthrough`. The first line reports your process ID and `queued=1`. From another terminal, run `jcmd <pid> Thread.print` with that ID. Find `quote-demo-0` waiting in `CountDownLatch.await`; its stack also shows `FutureTask.run` and `ThreadPoolExecutor.runWorker`. The second task has no stack of its own yet. When the gate opens, the program prints `1799, 2199`.

**Key points**
- `submit` queues or hands off a `FutureTask`; the worker runs it and the caller observes it.
- Queue insertion and shutdown can race, so the executor rechecks state after accepting an offer.
- The submission and result handoffs guarantee visibility, not safe concurrent mutation.

## Design for Saturation and Shutdown

Use *backpressure* to mean that a full downstream stage signals upstream to slow down or stop sending work. `AbortPolicy` gives you the signal, not the reaction. Checkout still has to decide whether to return temporary unavailability, use a quote that is still valid, or do something else allowed by the product. An immediate retry to the same full pool usually sends the same work back to the bottleneck.

```mermaid
flowchart TD
    Submit["Submit quote"] --> Admit{"Submission accepted?"}
    Admit -->|No| Busy["Report unavailable"]
    Admit -->|Yes| Wait["Wait within checkout budget"]
    Wait -->|Success| Quote["Use quote"]
    Wait -->|Deadline| Cancel["Cancel and report timeout"]
    Wait -->|Interrupted| Stop["Cancel and propagate interruption"]
    Wait -->|Task failed| Failure["Handle carrier failure"]
    Wait -->|Future cancelled| Cancelled["Report quote unavailable"]
```

1. **Submit quote** hands the carrier call to the pool. **Submission accepted?** is decided before waiting for any result.
2. On no, **Report unavailable** handles rejection. The pool may be full or shutting down; either way it did not accept this task.
3. On yes, **Wait within checkout budget** limits how long checkout waits for the accepted task to finish. That wait can include time in the queue.
4. On success, **Use quote** takes the returned value and continues checkout.
5. On deadline, **Cancel and report timeout** asks the task to stop and reports that checkout ran out of time.
6. On interruption, **Cancel and propagate interruption** asks the task to stop and lets the caller see that its own wait was interrupted.
7. On task failure, **Handle carrier failure** inspects the cause of `ExecutionException`. A carrier error is not evidence that the queue is full.
8. On future cancellation, **Report quote unavailable** handles `CancellationException`. For example, forced shutdown can cancel an accepted quote that is still queued. The `DeadlineQuotes` helper below lets this unchecked exception propagate to checkout.

The wrong timeout pattern waits for a result but discards the only cancellation handle when the wait fails. A timed `get` limits the caller's wait; it does not cancel the task.

```java
package com.example.executors;

import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

public final class WaitOnlyQuotes {
    private final ExecutorService pool;

    public WaitOnlyQuotes(ExecutorService pool) {
        this.pool = pool;
    }

    public int quote(Callable<Integer> carrierCall)
            throws InterruptedException, ExecutionException, TimeoutException {
        return pool.submit(carrierCall).get(300, TimeUnit.MILLISECONDS); // Loses the handle on timeout.
    }
}
```

Keep the handle and request cancellation when checkout no longer needs the result. Here `remainingNanos` is a budget supplied by the caller, not a fresh timeout for each step. `System.nanoTime()` measures elapsed time; subtract submission time so that it doesn't get added back to the wait.

```java
package com.example.executors;

import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

public final class DeadlineQuotes {
    private final ThreadPoolExecutor pool;

    public DeadlineQuotes(ThreadPoolExecutor pool) {
        this.pool = pool;
    }

    public int quote(Callable<Integer> carrierCall, long remainingNanos)
            throws InterruptedException, ExecutionException, TimeoutException {
        if (remainingNanos <= 0) {
            throw new TimeoutException("No time left to submit a quote");
        }

        long started = System.nanoTime();
        Future<Integer> quote = pool.submit(carrierCall);
        try {
            long waitNanos = remainingNanos - (System.nanoTime() - started);
            if (waitNanos <= 0) {
                throw new TimeoutException("Quote budget expired during submission");
            }
            return quote.get(waitNanos, TimeUnit.NANOSECONDS);
        } catch (InterruptedException | TimeoutException failure) {
            quote.cancel(true); // Request interruption if the task has started.
            if (quote instanceof Runnable queuedTask) {
                pool.remove(queuedTask); // Free its queue slot if it is still waiting.
            }
            throw failure;
        }
    }
}
```

With `QuotePool.create()`, the future returned by `submit` is the runnable wrapper the pool receives. Cancelling a queued `FutureTask` prevents its callable from running, but it does not automatically remove the wrapper from this executor's queue. `remove` attempts that cleanup. It can return false if a worker already took the task. On an array-backed queue, removal may scan and shift entries under the queue lock, so measure it if timeouts become frequent; don't treat it as free.

A running task may not stop just because its future was cancelled. `cancel(true)` asks for interruption, a cooperative signal delivered to the worker. Code can ignore it, and an operation that does not respond to interruption can continue to hold the worker. Give the actual carrier call its own time limit. If the call must fit within checkout's remaining budget, calculate that limit when the worker starts, after accounting for queue delay, and skip the call if the deadline has already passed. Cancellation also cannot undo a request the carrier has already received.

Changing the rejection handler changes the system's behavior under load. `CallerRunsPolicy` can slow a producer by running the task inline when the running pool cannot accept it. For checkout, that may instead tie up request threads and let additional carrier calls run outside the eight-worker limit. It also makes `submit` itself take as long as the task, before the caller can use `get` to enforce a wait budget. A handler that silently discards work is worse for callers expecting a result: if it discards a task passed through `submit` without cancelling it, the returned future may never complete.

Give the pool a single owner. That owner stops new submissions with `shutdown`, then waits a limited time for accepted work to finish. If the grace period expires, `shutdownNow` attempts to interrupt running workers and returns tasks that never started. Cancel those returned futures explicitly if callers hold them; removing them from the queue isn't the same as completing them.

```java
package com.example.executors;

import java.util.concurrent.Future;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

public final class QuotePoolShutdown {
    private QuotePoolShutdown() {
    }

    public static boolean stop(ThreadPoolExecutor pool) {
        pool.shutdown();
        try {
            if (pool.awaitTermination(2, TimeUnit.SECONDS)) {
                return true;
            }
            cancelWaiting(pool);
            return pool.awaitTermination(1, TimeUnit.SECONDS);
        } catch (InterruptedException interrupted) {
            cancelWaiting(pool);
            Thread.currentThread().interrupt(); // Preserve the signal for the owner.
            return pool.isTerminated();
        }
    }

    private static void cancelWaiting(ThreadPoolExecutor pool) {
        for (Runnable pending : pool.shutdownNow()) {
            if (pending instanceof Future<?> future) {
                future.cancel(false);
            }
        }
    }
}
```

Call `stop` from outside the pool. A worker waiting for its own pool to terminate is still part of the work that must finish. A `false` result means termination wasn't confirmed: report it instead of claiming all carrier calls stopped. `ExecutorService.close()` is useful for a small program like the walkthrough, where you control task completion. It waits for termination and is not a substitute for the timed shutdown policy of a server.

**Key points**
- A wait timeout, task cancellation, and a carrier call timeout solve different problems.
- Rejection is a signal the caller must handle; inline execution can defeat isolation.
- Shutdown needs an owner, a grace period, and a plan for work that never started.

## What Executors and Thread Pools Are NOT

```mermaid
flowchart LR
    Pool["Executor and pool"] --> Limit["Not a rate limiter"]
    Pool --> Store["Not a durable work queue"]
    Pool --> Depend["Not a dependency coordinator"]
```

1. **Executor and pool** decides how local work is admitted and run.
2. **Not a rate limiter** means a worker count controls simultaneous tasks, not how many requests begin per second.
3. **Not a durable work queue** means the waiting entries live in this process and do not survive its loss.
4. **Not a dependency coordinator** means the executor does not inspect which tasks need results from other tasks.

### Not a Rate Limiter

A *rate limiter* bounds how many operations may start in a period. Eight workers can produce very different request rates depending on how quickly each carrier call completes. A full pool tells you your local capacity is exhausted; an empty pool does not tell you whether you have exhausted a carrier's requests-per-second quota. Apply that quota where you start the call, and account for all service instances if the quota is shared.

### Not a Durable Work Queue

A *durable work queue* stores accepted work outside the process so that a replacement process can recover it. An executor queue is appropriate for quotes: if checkout disappears, the abandoned quote is usually no longer useful. It is not sufficient as the sole record of a confirmed shipment that the customer expects you to send. Persist that obligation, and design retries so that processing it twice does not create two shipments.

### Not a Dependency Coordinator

A *dependency* is work that must finish before another task can continue. The following method submits a parent task and then has that parent submit a child to the same one-worker pool. The parent occupies the only worker while waiting for the child. Nothing is wrong with the queue: it has accepted work that cannot start until the parent stops waiting. This is *thread starvation*: a task cannot get the thread it needs because all eligible workers are occupied. Here the timed wait makes the failure observable rather than indefinite.

```java
package com.example.executors;

import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

public final class DependentQuotes {
    private DependentQuotes() {
    }

    public static Future<Integer> wrong(ExecutorService singleWorkerPool) {
        return singleWorkerPool.submit(() -> {
            Future<Integer> base = singleWorkerPool.submit(() -> 1799);
            try {
                return base.get(100, TimeUnit.MILLISECONDS) + 200; // Child needs this worker.
            } finally {
                base.cancel(false);
            }
        });
    }

    public static Future<Integer> right(
            ExecutorService pool, Callable<Integer> carrierCall) {
        return pool.submit(() -> carrierCall.call() + 200); // One task owns both steps.
    }
}
```

The corrected method runs the dependent steps in one task. Adding one worker to the wrong version may make a single request pass, but enough parent tasks can occupy the larger pool and recreate the failure. If the steps truly need separate execution, arrange for the next step to be submitted after the first completes rather than holding a worker while it waits for queued work in the same pool.

**Key points**
- A concurrency cap does not enforce a requests-per-second quota.
- An in-memory queue is not a record of business obligations.
- A pool can starve even when it accepts every task; check who waits for whom.

## Putting It All Together

Start with a testable operating contract. Each accepted quote occupies at most one worker at a time. The pool can grow to eight such workers and hold at most 32 waiting tasks. Once saturated, it rejects rather than retaining another task or making checkout run the carrier call inline. Those are starting values to validate, not universal defaults.

```mermaid
flowchart LR
    Load["Load test"] --> Split["Measure queue wait and call time"]
    Split --> Pressure{"Which limit hurts?"}
    Pressure -->|Queue delay| Queue["Reduce stale waiting"]
    Pressure -->|Slow calls| Carrier["Protect carrier capacity"]
    Pressure -->|None| Keep["Keep current limits"]
```

1. **Load test** sends ordinary traffic, a short burst, and traffic while a test carrier is deliberately slow. Exercise shutdown while work is in flight as a separate case.
2. **Measure queue wait and call time** records submission-to-start and start-to-finish separately. Otherwise, a quote delayed in the queue can look like a slow carrier call.
3. **Which limit hurts?** compares those measurements with the checkout response budget, rejection count, and downstream capacity.
4. If **Queue delay** dominates, **Reduce stale waiting** means shortening the queue or rejecting work that cannot start on time. A larger queue might reduce immediate rejections while increasing timeouts.
5. If **Slow calls** dominate, **Protect carrier capacity** means checking the carrier deadline and concurrency budget before adding workers. More concurrent calls can put more pressure on the service that is already slow.
6. If **None** of the limits hurt under the traffic you intend to support, **Keep current limits**. Confirm that excess traffic still gets rejected promptly instead of slowing unrelated work.

Record how many submissions are rejected and how many accepted tasks expire, in addition to timings for completed work. `getActiveCount()` is an estimate, and `getQueue().size()` is a snapshot. Use them to explain trends, not to decide whether an individual submission is safe; another thread can change both before you call `submit`. In a saturation test, hold all eight workers, fill all 32 queue slots, and verify that the next submission fails. Release the workers in cleanup so the test can always terminate.

A dedicated pool isn't always worth keeping. If one synchronous call already meets the service's capacity and isolation requirements, dispatching it to another thread adds a handoff and can add queue delay without shortening the carrier call itself. If you choose a thread-per-task executor for virtual threads, which are lightweight Java threads, it removes the need to reuse a small set of platform workers. It does not replace the carrier concurrency limit or the policy for excess submissions. Put those limits where they protect the resource.

The design is finished when you can explain what happens to the next quote while the carrier is slow: where it waits, how long checkout will care about it, what stops it from consuming capacity after that, and what the customer sees if there's no room.

**Key points**
- Measure queue delay separately from task duration, and count rejection and timeout separately.
- Validate burst handling, slow dependencies, and shutdown before tuning pool sizes.
- Keep an executor only when its execution and overload policies solve a problem you actually have.
