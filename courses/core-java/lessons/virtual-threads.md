# Virtual Threads

The checkout page takes a quarter of a second to get a shipping quote. Most of that time is spent waiting for another service. The Java code does little more than send a request, check the response, and return it.

The checkout service runs each request on one of 64 platform threads. A *platform thread* is a Java thread backed by an operating-system thread for its lifetime. When all 64 requests are waiting for quotes, request 65 sits in a queue. The CPU can be mostly idle while the queue grows.

After switching to virtual threads, the team keeps the same blocking code: send the request and wait for the answer. The difference is that the Java runtime can suspend a waiting task and use the underlying platform thread to run another one.

The queue at the 64-worker pool disappears. The shipping service, however, still has a limit. The team now controls that limit directly: allow only a fixed number of shipping calls at once, give each call a deadline, and reject excess checkout work rather than letting it pile up.

**A virtual thread is a Java thread that the JVM schedules on a platform thread and can suspend during supported waits so that the platform thread can run other work.**

## The Problem Is Waiting

A *task* is one unit of work, such as fetching a shipping quote. An *in-flight* task has started but has not finished, even if it is doing nothing at this instant. With blocking code, the task's method does not return until it has a result or fails. That does not mean the method needs a CPU for the whole interval.

```mermaid
flowchart TD
    Request["Checkout request"] --> Slot{"Worker available?"}
    Slot -->|Yes| Worker["Platform worker"]
    Slot -->|No| Queue["Request queue"]
    Queue -->|Worker frees up| Worker
    Worker --> Wait["Wait for shipping quote"]
    Wait --> Response["Checkout response"]
```
1. A **Checkout request** arrives and needs a worker before it can run the checkout code.
2. **Worker available?** checks whether a worker from the fixed pool can accept the request.
3. If yes, a **Platform worker** takes the request. If no, the **Request queue** holds it until a worker frees up.
4. The **Platform worker** reaches **Wait for shipping quote** and remains assigned to the request. The operating system can run other threads, but this worker cannot take another checkout request.
5. When the quote arrives, the worker builds the **Checkout response** and becomes available to the pool again.

Suppose 400 requests per second arrive and each would occupy a worker for about 250 milliseconds if it started immediately. At that rate, you need about 100 requests in flight on average: `400 × 0.25`. A 64-worker pool cannot keep that many requests running. If arrivals continue to outpace completions, the queue keeps growing. A request can spend more time waiting for a worker than waiting for its quote. These numbers illustrate the arithmetic, not a benchmark.

A virtual thread lets you keep one thread per task without reserving one operating-system thread for each supported wait. The platform thread that runs a virtual thread is called its *carrier*. The carrier is still busy while the virtual thread runs Java code. The saving comes when the virtual thread can give up the carrier while it waits.

This is a useful change when you have many independent tasks that spend much of their time waiting. It is not a reason to migrate a small, stable worker pool whose queue is consistently empty. And if the shipping service already limits completions, removing your local worker queue only changes where requests wait or fail. It does not make the shipping service answer faster.

**Key points**
- A request can occupy a platform worker without using a CPU.
- Virtual threads make supported waits cheaper; they do not make the thing you wait for faster.
- Look for worker queue time and waiting-heavy tasks before changing the execution model.

## Run One Task per Virtual Thread

An *executor* accepts tasks and arranges for them to run. A fixed thread pool keeps a fixed number of workers and gives each worker successive tasks. A thread-per-task executor instead creates a new thread for each submitted task. With virtual threads, the second model is usually the one you want.

```mermaid
flowchart LR
    Tasks["Quote tasks"] --> Fixed["Fixed virtual worker pool"]
    Fixed --> Queue["Extra tasks wait for workers"]
    Tasks --> PerTask["Virtual-thread-per-task executor"]
    PerTask --> Threads["One virtual thread per task"]
```
1. **Quote tasks** are independent calls that can be submitted without waiting for one another.
2. A **Fixed virtual worker pool** still lets only its configured number of workers take tasks at once. Using a virtual thread factory changes the worker type, not the pool's dispatch rules.
3. **Extra tasks wait for workers** even when every worker is parked and carriers are free. Each worker must finish its current task before taking another.
4. A **Virtual-thread-per-task executor** assigns **One virtual thread per task**. A waiting task retains its own Java thread, but it does not reserve a worker from a fixed application pool.

Here is the misleading migration. The factory creates virtual threads, but the executor still runs at most 32 quote tasks at once and queues the rest. If the goal is to protect the shipping service, the cap is also at the wrong place: the worker is occupied even during work that does not call shipping.

```java
package com.example.threads;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

public final class PooledQuoteTasks {
    public static List<String> fetchAll(List<Callable<String>> tasks)
            throws InterruptedException, ExecutionException {
        try (var workers = Executors.newFixedThreadPool(
                32, Thread.ofVirtual().factory())) { // Still only 32 task workers.
            List<String> quotes = new ArrayList<>(tasks.size());
            for (Future<String> result : workers.invokeAll(tasks)) {
                quotes.add(result.get());
            }
            return quotes;
        }
    }
}
```

Use `Executors.newVirtualThreadPerTaskExecutor()` for independent blocking tasks. A `Callable` supplies a result or throws an exception. Submitting one returns a `Future`, a handle you can use to wait for the result or request cancellation. This example uses a timed sleep to stand in for the network so you can run it without a shipping service.

```java
package com.example.threads;

import java.time.Duration;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

public final class QuoteTasks {
    public static void main(String[] args)
            throws InterruptedException, ExecutionException {
        try (var workers = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<String> standard = workers.submit(() -> quote("standard"));
            Future<String> express = workers.submit(() -> quote("express"));

            System.out.println(standard.get());
            System.out.println(express.get());
        }
    }

    private static String quote(String service) throws InterruptedException {
        Thread.sleep(Duration.ofMillis(250)); // Stands in for a supported wait.
        return service + ": virtual=" + Thread.currentThread().isVirtual();
    }
}
```

Both tasks are submitted before either `get()` runs. The program prints `standard: virtual=true` and then `express: virtual=true`. That order comes from the caller's two `get()` calls; it does not tell you which task finished first. A task exception comes back through `get()` as the cause of an `ExecutionException`.

The executor in this program belongs to the program, so the outer `try` closes it. Closing an `ExecutorService` normally waits for submitted work to finish. In a long-running service, create the executor at the boundary that owns its lifetime and close it at shutdown. Do not create an executor just to move a single synchronous call from one virtual thread to another. Also do not assume the new executor is a capacity limit: it creates threads as tasks arrive, without a configured maximum task count.

**Key points**
- Use one virtual thread per blocking task, not a fixed pool of virtual workers.
- Submit both independent tasks before waiting if you want their waits to overlap.
- Executor lifetime and admission capacity are separate design decisions.

## Under the Hood

*Mounting* means running a virtual thread on a carrier; *unmounting* means detaching it so the carrier can run something else. To see exactly where that happens, follow one callable that uses `LockSupport.park()`. Parking asks the runtime to suspend the current thread until it can continue. `LockSupport.unpark(thread)` lets a particular thread continue. The diagram shows the simple case where the caller releases a thread that has already parked.

```mermaid
sequenceDiagram
    participant C as Caller
    participant E as Executor
    participant S as Scheduler
    participant P as Carrier
    participant W as Waiter
    participant F as Future
    C->>E: Submit callable
    E->>W: Create and start virtual thread
    W->>S: Start path enqueues the continuation
    par Submission returns
        E-->>C: Return Future
    and Initial execution
        S-->>P: Worker takes the continuation
        P->>W: Mount and run
        W-->>P: Yield from park
        P->>W: Unmount
    end
    C->>C: Set shared release flag
    C->>W: Call unpark
    W->>S: Unpark path enqueues the continuation
    S-->>P: Worker takes the continuation
    P->>W: Mount and resume
    W->>F: Complete with result
    F-->>C: Result available from get
```
1. **Caller** passes a `Callable` to **Executor**, which prepares a `Future` for the result.
2. **Executor** creates and starts **Waiter** before returning the `Future`. Starting the virtual thread enqueues its continuation on **Scheduler**. The callable may begin before or after `submit()` returns.
3. A **Carrier** worker takes the continuation from the scheduler's work queues.
4. **Carrier** mounts **Waiter** and runs the callable. Inside that callable, `Thread.currentThread()` identifies **Waiter**, not **Carrier**.
5. **Waiter** parks and yields. Its execution state is saved, it unmounts, and **Carrier** can take another runnable task while the wait continues.
6. **Caller** stores the release condition in a shared flag and calls `LockSupport.unpark` for **Waiter**.
7. Because **Waiter** is already parked, the wake-up path makes it runnable and enqueues its continuation on **Scheduler**. **Caller** does not run the rest of the callable.
8. A **Carrier** worker takes the continuation. It need not be the worker that ran the virtual thread before it parked.
9. **Carrier** mounts **Waiter**. The callable continues from its wait, rechecks the flag, and returns.
10. **Waiter** completes the **Future** with the result. **Caller** can retrieve it with `get()`; if the caller is already blocked in `get()`, completion lets it proceed.

### What Exists Before a Task Runs

In OpenJDK 25, `Executors.newVirtualThreadPerTaskExecutor()` uses a virtual `ThreadFactory` and an internal `ThreadPerTaskExecutor`. Constructing the executor does not prestart a set of virtual workers. It prepares a way to create threads and keeps track of the threads it starts so it can manage termination.

On submission, the executor creates a `java.lang.VirtualThread` through the factory. The default virtual-thread scheduler is a `ForkJoinPool` separate from the common fork/join pool used by other Java facilities. Carrier workers run scheduler work as needed. You do not get another carrier pool every time you create another virtual-thread executor. The scheduler's default target parallelism is the number of processors available to the JVM, not the number of tasks it can have waiting.

### What Survives a Wait

A *continuation* is execution state that can be suspended and resumed. OpenJDK uses `jdk.internal.vm.Continuation` to run the virtual thread's Java code. When an ordinary park yields, the JVM preserves the suspended call frames in *stack chunks*, objects on the Java heap. When the thread resumes, those frames let the JVM continue from the waiting call rather than call the task from the beginning.

The thread's identity stays the same even if the carrier changes. So do the references held by its suspended frames. If a waiting method still needs a large request body or a collection of quotes, that data can stay live for the entire wait. A virtual thread can be cheap to create and still be expensive to keep waiting because of what the task holds.

`LockSupport` has a one-slot *permit*: a signal that lets one park return. If `unpark` happens before `park`, a subsequent park can consume that permit without suspending. A park can also return on interruption or without a signal. The permit is not the business condition. This example stores that condition in an `AtomicBoolean` and checks it in a loop. Completion is a separate step: the `Future` publishes the result, and a successful `get()` gives the caller the visibility guarantees for the task's actions.

### See It Yourself

Run this program with one carrier allowed in the default scheduler. The first task cannot finish until the main thread releases it. Before releasing it, `main` submits a second task and waits for that task to finish. If the waiting task kept the only carrier tied up, the second task could not run.

```java
package com.example.threads;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.LockSupport;

public final class ParkingTrace {
    public static void main(String[] args) throws Exception {
        var entered = new CountDownLatch(1);
        var released = new AtomicBoolean();
        var waiter = new AtomicReference<Thread>();

        try (var workers = Executors.newVirtualThreadPerTaskExecutor()) {
            Future<Boolean> waiting = workers.submit(() -> {
                Thread current = Thread.currentThread();
                current.setName("quote-waiter");
                waiter.set(current);
                entered.countDown();
                while (!released.get()) {
                    LockSupport.park(); // A supported wait releases the carrier.
                    if (current.isInterrupted()) {
                        throw new InterruptedException("quote waiter interrupted");
                    }
                }
                return current == Thread.currentThread();
            });

            try {
                if (!entered.await(5, TimeUnit.SECONDS)) {
                    throw new IllegalStateException("quote waiter did not enter");
                }
                Future<Boolean> probe = workers.submit(() -> {
                    return Thread.currentThread().isVirtual();
                });
                System.out.println("Probe ran on a virtual thread: "
                        + probe.get(5, TimeUnit.SECONDS));
                System.out.println("Waiting task done: " + waiting.isDone());
                System.out.println("PID " + ProcessHandle.current().pid()
                        + " — press Enter to release the waiter");

                var console = new BufferedReader(
                        new InputStreamReader(System.in, StandardCharsets.UTF_8));
                console.readLine();
            } finally {
                released.set(true);
                Thread parked = waiter.get();
                if (parked != null) {
                    LockSupport.unpark(parked);
                }
            }

            System.out.println("Same Java thread after the wait: "
                    + waiting.get(5, TimeUnit.SECONDS));
        }
    }
}
```

Save the block as `ParkingTrace.java` and run it with JDK 25. The scheduler settings constrain this experiment, not the number of operating-system threads used by the whole JVM.

```bash
mkdir -p out
javac -d out ParkingTrace.java
java -Djdk.virtualThreadScheduler.parallelism=1 \
     -Djdk.virtualThreadScheduler.maxPoolSize=1 \
     -cp out com.example.threads.ParkingTrace
```

The probe reports `true` and the waiting task reports `false`. While the program waits for Enter, run `jcmd` in another terminal with the printed process ID and a fresh, writable output path. A *thread dump* is a snapshot of thread stacks. This command includes virtual threads, so search the JSON for `quote-waiter` and look for the park on its stack.

```bash
jcmd "$PID" Thread.dump_to_file -format=json /tmp/quote-threads.json
```

Press Enter. The final line reports `true`: parking changed whether the task occupied a carrier, not which Java thread was running the callable.

**Key points**
- A submitted virtual thread runs when a carrier takes its continuation from the scheduler.
- A supported park can free the carrier while the waiting task retains its stack and references.
- The Java thread's identity survives unmounting and remounting.

## Where Migration Breaks in Production

A *downstream dependency* is a service that your code calls to finish its own work. When shipping slows from 250 milliseconds to two seconds, cheap waiting lets more tasks stay alive. Without a limit, those tasks can hold request objects, occupy HTTP resources, and wait on a service that is already struggling. The bottleneck has moved, not vanished.

```mermaid
flowchart TD
    Quote["Quote task"] --> Permit{"Acquire permit with 20 ms timeout"}
    Permit -->|Timed out| Busy["Throw capacity timeout"]
    Permit -->|Interrupted| Interrupted["Throw InterruptedException"]
    Permit -->|Acquired| Call["Build and send request while holding permit"]
    Call -->|Response| Read["Check for HTTP 200"]
    Call -->|Throws| Release["Release permit in finally"]
    Read -->|HTTP 200 or error| Release
    Release --> Outcome["Return quote or propagate failure"]
```
1. A **Quote task** reaches the shipping boundary and asks for a permit, one unit of permission to make an in-flight call.
2. If acquisition times out, the task throws a capacity timeout without sending an HTTP request. If acquisition is interrupted, it throws `InterruptedException`. Neither path releases a permit because neither acquired one.
3. Once acquired, the permit stays held while the gateway builds and sends the request and checks the response.
4. The gateway accepts HTTP 200 and treats any other status as an error. Request construction or sending can also throw.
5. Every path after acquisition releases the permit in `finally` before the caller receives the quote or exception.

### Put the Limit Around the Call

A *semaphore* tracks a number of permits. A caller acquires one before entering the protected operation and releases it on exit. Here it caps concurrent calls per gateway instance. It is not a rate limit: if responses come back faster, the same permits can be reused more times per second. The example expects an endpoint you control that returns a short quote body.

```java
package com.example.threads;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Objects;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

public final class QuoteGateway {
    private final HttpClient client;
    private final Semaphore permits;

    public QuoteGateway(HttpClient client, int maxInFlight) {
        if (maxInFlight < 1) {
            throw new IllegalArgumentException("maxInFlight must be positive");
        }
        this.client = Objects.requireNonNull(client);
        this.permits = new Semaphore(maxInFlight);
    }

    public String fetch(URI quoteUri)
            throws IOException, InterruptedException, TimeoutException {
        if (!permits.tryAcquire(20, TimeUnit.MILLISECONDS)) { // Bound the wait for a slot.
            throw new TimeoutException("shipping quote capacity exhausted");
        }

        try {
            HttpRequest request = HttpRequest.newBuilder(quoteUri)
                    .timeout(Duration.ofMillis(300))
                    .GET()
                    .build();
            HttpResponse<String> response =
                    client.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200) {
                throw new IOException("shipping returned HTTP " + response.statusCode());
            }
            return response.body();
        } finally {
            permits.release();
        }
    }
}
```

The 20-millisecond permit wait and the HTTP request timeout address different parts of the call. Neither bounds how many tasks arrive at the same time. You still need *admission control*: a rule that rejects excess incoming work before it can accumulate. You also need to size the permits for the real dependency. At 32 permits and an average slot occupancy of 250 milliseconds, one instance can sustain about 128 calls per second under those assumptions, not the 400 requests per second from the earlier example. Four service replicas with 32 permits each can offer up to 128 concurrent calls to the same provider. Make that a deliberate choice.

### Separate Pinning From Serialization

*Pinning* means a virtual thread cannot unmount from its carrier at a point where it would otherwise give it up. In Java 25, ordinary Java `synchronized` code does not by itself cause this. Java 24 changed how the JVM handles monitors, the locks used by `synchronized`. Advice written for Java 21 to replace every `synchronized` block to avoid virtual-thread pinning does not apply here.

A monitor can still *serialize* work, meaning only one caller at a time can enter the protected code. This wrapper takes a gateway designed for concurrent use and cuts it back to one call at a time. The waiting virtual thread may unmount on its network call, but it does not release its monitor by unmounting.

```java
package com.example.threads;

import java.io.IOException;
import java.net.URI;
import java.util.Objects;
import java.util.concurrent.TimeoutException;

public final class SerializedQuoteGateway {
    private final QuoteGateway delegate;

    public SerializedQuoteGateway(QuoteGateway delegate) {
        this.delegate = Objects.requireNonNull(delegate);
    }

    public synchronized String fetch(URI quoteUri)
            throws IOException, InterruptedException, TimeoutException {
        return delegate.fetch(quoteUri); // Holds the monitor across the entire HTTP call.
    }
}
```

Use `QuoteGateway` directly here: the wrapper protects no application state. If you do need a lock to protect a shared value, keep only the operations that need the lock inside it. Do not remove a lock that protects a real consistency rule merely to improve concurrency.

Pinning can still happen when a native frame prevents a virtual thread from yielding, for example if native code calls back into Java and that callback parks. Frequent or long pins can exhaust carriers even when the CPU is not saturated. To investigate, use Java Flight Recorder, the JDK's event recorder, and inspect `jdk.VirtualThreadPinned` during the slow interval. No recorded pins does not prove there were none; check whether the event was enabled and whether its threshold or the recording window excluded them. Also inspect dependency latency and lock contention: a slow dependency or a contended monitor can explain poor throughput without a pin.

**Key points**
- Bound concurrency where the scarce resource is used, and bound incoming work separately.
- Release a permit on every exit after acquisition, including failure and interruption.
- In Java 25, ordinary monitor use is not pinning, but a lock held across I/O still serializes callers.

## What Virtual Threads Are NOT

```mermaid
flowchart TD
    Symptom["Slow checkout under load"] --> Cause{"What is limiting progress?"}
    Cause -->|CPU busy| CPU["Bound CPU work"]
    Cause -->|Abandoned work still running| Cancel["Request cancellation of owned work"]
    Cause -->|Concurrent updates conflict| State["Protect shared state"]
```
1. Start with **Slow checkout under load** and ask **What is limiting progress?** A single latency number does not distinguish these failure modes.
2. If **CPU busy** is the problem, **Bound CPU work** limits how much computation competes for the cores.
3. If **Abandoned work is still running**, request cancellation when the caller owns the task and no longer needs it. The task may keep consuming capacity until it actually stops.
4. If **Concurrent updates conflict**, **Protect shared state** by choosing a thread-safe operation or holding a lock around the operations that must happen together.

### Not More CPU Cores

A carrier runs one virtual thread at a time. A virtual thread that spends a long time computing without blocking can occupy its carrier throughout that computation. The operating system can preempt the carrier, meaning it can pause that operating-system thread to run another one. That is different from the virtual-thread scheduler giving another virtual thread a turn on the same carrier. The default virtual-thread scheduler does not time-slice virtual threads.

If measurements show that a CPU-heavy quote calculation delays unrelated blocking tasks, you can run that calculation on a separate platform-thread executor with a bounded queue. This applies to expensive computation, not to every small calculation around a network call.

```java
package com.example.threads;

import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

public final class QuoteCpuExecutor {
    public static ExecutorService create(int workers, int queueCapacity) {
        return new ThreadPoolExecutor(
                workers, workers, 0L, TimeUnit.MILLISECONDS,
                new ArrayBlockingQueue<>(queueCapacity),
                Executors.defaultThreadFactory(),
                new ThreadPoolExecutor.AbortPolicy()); // Reject when the queue is full.
    }
}
```

Choose the worker count based on measured CPU contention and leave room for other work in the process. This executor separates queues; it does not reserve cores. Adding more runnable tasks to a CPU-saturated service often increases the time requests spend waiting to run.

### Not Automatic Cancellation

A *deadline* is the point after which a result is no longer useful. A timed `Future.get()` by itself only limits how long the caller waits. On timeout, the quote task can still be running. If the caller owns the task and no longer needs the result, combine the timed wait with cancellation.

```java
package com.example.threads;

import java.time.Duration;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

public final class QuoteDeadline {
    public static <Result> Result await(Future<Result> work, Duration budget)
            throws InterruptedException, ExecutionException, TimeoutException {
        try {
            return work.get(budget.toNanos(), TimeUnit.NANOSECONDS);
        } catch (TimeoutException | InterruptedException stoppedWaiting) {
            work.cancel(true); // Ask an already-running task to stop.
            throw stoppedWaiting;
        }
    }
}
```

*Interruption* is a cooperative stop signal, not a forced kill. In this lesson's executor, cancellation can interrupt the task's virtual thread. The interruptible permit wait can then stop, or `HttpClient.send` can attempt to cancel the HTTP exchange. That does not prove the server never received the request. Nor does cancellation prove the Java task has exited: code that ignores interruption can keep going. Because the gateway releases its permit in the task's own `finally` block, the caller giving up does not prematurely free that slot.

### Not a Fix for Shared-State Bugs

A *data race* occurs when threads access the same memory without the required ordering and at least one access is a write. Two virtual threads that increment a shared ordinary counter can still lose an update. Changing carriers neither creates nor repairs the ordering you need. For a counter, use an atomic operation such as `AtomicLong.incrementAndGet()`; for a rule involving several fields, protect the whole update.

`ThreadLocal` stores a value for the current Java thread. Its values stay with a virtual thread across carrier changes, not with the carrier. A cache that once held one object per platform worker can now allocate one per request task, with little or no reuse. Pass request data explicitly where you can, and keep per-thread values small where an API requires them.

**Key points**
- Virtual threads increase waiting capacity, not CPU capacity.
- A timed wait stops the caller from waiting; cancellation asks the task to stop.
- Shared-state rules remain the same, and per-thread allocations can multiply.

## Putting It All Together

For checkout, use one virtual thread to run the request, one limit for requests admitted to the handler, and another for calls to shipping. Keep the shipping call on the request's virtual thread. That makes the path from admission to release easy to follow: if the task exits normally, fails, or cooperates with cancellation, it releases the capacity it acquired.

```mermaid
flowchart TD
    Request["Checkout task"] --> Gate{"Admission slot now?"}
    Gate -->|No| Reject["Reject checkout"]
    Gate -->|Yes| Handler["Admitted virtual thread"]
    Handler --> Shipping["QuoteGateway"]
    Shipping --> Leave["Release admission slot"]
    Leave --> Result["Return quote or failure"]
```
1. A **Checkout task** starts running on its virtual thread and asks **Admission slot now?** before it enters the slower shipping path.
2. If there is no slot, **Reject checkout** returns an overload signal immediately. The handler does not queue for admission.
3. If a slot is available, the **Admitted virtual thread** calls **QuoteGateway** directly. The gateway controls how many tasks can actually make a shipping call.
4. **Release admission slot** runs when the gateway returns or throws. The slot remains held until the task leaves the admitted work.
5. **Return quote or failure** gives the caller the task's outcome. The caller can separately enforce how long it is willing to wait.

```java
package com.example.threads;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.time.Duration;
import java.util.Objects;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeoutException;

public final class CheckoutQuotes {
    private final QuoteGateway shipping;
    private final Semaphore admitted;

    public CheckoutQuotes(QuoteGateway shipping, int maxAdmitted) {
        if (maxAdmitted < 1) {
            throw new IllegalArgumentException("maxAdmitted must be positive");
        }
        this.shipping = Objects.requireNonNull(shipping);
        this.admitted = new Semaphore(maxAdmitted);
    }

    public String handle(URI quoteUri)
            throws IOException, InterruptedException, TimeoutException {
        if (!admitted.tryAcquire()) { // Fail fast rather than queue for admission.
            throw new RejectedExecutionException("checkout capacity exhausted");
        }
        try {
            return shipping.fetch(quoteUri);
        } finally {
            admitted.release();
        }
    }

    public static void main(String[] args) throws Exception {
        if (args.length != 1) {
            throw new IllegalArgumentException("Pass one shipping quote URI");
        }
        URI quoteUri = URI.create(args[0]);

        try (var http = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(100))
                .build();
             var workers = Executors.newVirtualThreadPerTaskExecutor()) {
            var gateway = new QuoteGateway(http, 32);
            var checkout = new CheckoutQuotes(gateway, 128);
            Future<String> request = workers.submit(() -> checkout.handle(quoteUri));
            System.out.println(QuoteDeadline.await(request, Duration.ofMillis(350)));
        }
    }
}
```

Run the launcher against an endpoint you control that returns status `200` and a short body. Save the other two classes under their public class names and compile them with the launcher.

```bash
mkdir -p out
javac -d out QuoteGateway.java QuoteDeadline.java CheckoutQuotes.java
java -cp out com.example.threads.CheckoutQuotes http://localhost:8080/quote
```

The launcher bounds its result wait, not the time it takes for the whole process to exit. Closing its executor still waits for running work to stop. Likewise, the handler's 128-slot limit protects work *inside* the handler, not thread creation before it. In a real server, enforce an ingress limit before dispatch where possible, and carry the remaining request budget forward rather than granting a fresh full timeout at each layer.

Before calling the migration done, test the system with a slow shipping endpoint, not just a fast one. Watch admitted request count, checkout rejections, permit timeouts, and shipping latency separately. If the provider slows down, you want bounded waiting and a clear overload signal. If memory keeps growing while CPU remains idle, look at what suspended tasks retain and where they are accumulating before increasing any limit.

**Key points**
- Run blocking request code directly on its virtual thread unless you need independent work to overlap.
- Enforce separate limits for admitted requests and downstream calls.
- Validate the slow-dependency case: waiting should stay bounded, and overload should be visible.
