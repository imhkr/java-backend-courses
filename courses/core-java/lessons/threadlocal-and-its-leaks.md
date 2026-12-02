# ThreadLocal and Its Leaks

At 10:02, an invoice service starts logging request `req-481` against calls to `/health`. The invoice response was correct. The health check was correct. The log was not: the health check ran on the same worker thread that had processed the invoice, and that worker still held the invoice's request ID.

The team fixes the log by setting a fresh ID at the start of every request. That hides the symptom on paths that set an ID, but it does not fix the lifetime of the data. An idle worker still holds its last ID. A worker that takes an early return or runs maintenance work can still read an ID it never set.

The original design had a reasonable goal: give a logging helper access to the current request ID without adding an argument to every method between the request handler and the logger. The mistake was treating a worker's lifetime as if it were a request's lifetime.

After the fix, the request boundary installs the ID, calls the handler, and removes the ID in a `finally` block. The same worker can run a health check next without inheriting the invoice's data. Work sent to another thread receives the ID explicitly if it needs it.

**A `ThreadLocal` is a key that lets each Java thread hold its own value, with a lifetime you must manage when the thread outlives the work that uses it.**

## The Thread Is Not the Request

A thread pool is a group of workers that execute submitted tasks. A worker is a thread that can take another task after finishing the current one. From the pool's point of view, the invoice task and the health check are unrelated units of work. From `ThreadLocal`'s point of view, they are two calls made by the same thread.

There is no request identifier in the lookup. When a helper calls `REQUEST_ID.get()`, Java uses the current thread and the identity of `REQUEST_ID`, the `ThreadLocal` instance. Declare the key `static final` and callers share the same key, not the same value. Two threads can each bind a different request ID to that key.

A *binding* is the association between a key and its value on one thread. In the broken service, the invoice task creates a binding and never clears it. When the health check uses the same key, it sees that binding. No two threads need to access the value at the same time for the bug to happen.

```mermaid
sequenceDiagram
    participant Invoice as Invoice task
    participant Worker as Worker
    participant Local as Request ID slot
    participant Health as Health task
    Invoice->>Worker: Runs on Worker
    Worker->>Local: Sets req-481
    Invoice-->>Worker: Returns without cleanup
    Health->>Worker: Runs on Worker next
    Worker->>Local: Reads request ID
    Local-->>Worker: Returns req-481
```
1. **Invoice task** runs on **Worker**. The pool lends that thread to the task; it does not create a new thread for the request.
2. **Worker** sets `req-481` in its **Request ID slot**, the binding for this particular `ThreadLocal` key.
3. **Invoice task** returns control to **Worker** without cleanup. Returning from a method does not remove a binding.
4. **Health task** runs on **Worker** next. It gets the same thread but represents a different operation.
5. **Worker** reads its **Request ID slot** because the health check uses the same logging helper.
6. **Request ID slot** returns `req-481`. Java has no reason to distinguish the health check from the task that wrote it.

Here is the bug without a web server. The single-thread executor queues the second task onto the same worker. Calling `Future.get()` waits for the preceding task to finish, so the result does not depend on a race.

```java
package com.example.threadlocal;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class LeakyRequestIdDemo {
    private static final ThreadLocal<String> REQUEST_ID = new ThreadLocal<>();

    public static void main(String[] args) throws Exception {
        try (ExecutorService executor = Executors.newSingleThreadExecutor()) {
            executor.submit(() -> {
                REQUEST_ID.set("req-481"); // The task never removes this binding.
                System.out.println("invoice: " + REQUEST_ID.get());
            }).get();

            executor.submit(() -> {
                System.out.println("health: " + REQUEST_ID.get());
            }).get();
        }
    }
}
```

```text
invoice: req-481
health: req-481
```

The problem has two effects that you should diagnose separately. **Context contamination** means work reads a binding that belongs to earlier work. **Memory retention** means a value stays reachable after its useful lifetime, so the garbage collector cannot reclaim it. A stale request ID can contaminate logs without using much memory. A binding that holds a large object graph can cause retention even if nothing ever reads it again.

In this demo, the executor closes and its worker terminates. That limits the duration of the problem but does not prevent the wrong result. In a server, workers can survive for hours. The number of workers, the number of keys they touch, and the memory reachable from each value matter more than the number of requests shown in a traffic dashboard.

**Key points**
- `ThreadLocal` isolates bindings by Java thread, not by request or task.
- A reused worker can read old data without any race.
- Context contamination and memory retention are separate failure modes.

## Give the Binding an Owner

The best place to set a binding is usually the place that knows when the work is finished: the request entry point, a job runner, or the `Runnable` that represents a submitted task. That boundary owns both installation and cleanup. A logging helper may read the value, but it should not decide when the request starts or ends.

At an outer boundary that owns the whole binding, use `set`, then call the work inside `try`, then `remove` in `finally`. Put the first operation that can fail after installation inside the `try`. Removing the binding only after a successful return leaves precisely the paths where you need cleanup uncovered.

```mermaid
flowchart TD
    Enter["Request boundary"] --> Bind["Install request ID"]
    Bind --> Work["Run request work"]
    Work -->|Returns| Success["Keep result"]
    Work -->|Throws| Failure["Keep exception"]
    Success --> Cleanup["Remove binding in finally"]
    Failure --> Cleanup
    Cleanup --> Exit["Leave request boundary"]
```
1. **Request boundary** accepts a request ID and the work that belongs to it. It owns the binding for that work.
2. **Install request ID** writes the ID to the current thread before any handler or logging helper needs it.
3. **Run request work** executes the handler on the same thread. Calls from that handler can read the installed ID.
4. If the handler returns, **Keep result** preserves its result across cleanup. If it throws, **Keep exception** preserves the exception instead.
5. Both paths reach **Remove binding in finally**. Removing the association does not turn a failure into a success.
6. **Leave request boundary** returns the result or propagates the exception. The worker no longer has this request's binding.

The next example deliberately fails the invoice task. `Future.get()` reports a task failure as an `ExecutionException`. Reading that exception does not perform cleanup; the worker already ran `finally` before the failure reached the caller.

```java
package com.example.threadlocal;

import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class CleanRequestIdDemo {
    private static final ThreadLocal<String> REQUEST_ID = new ThreadLocal<>();

    private static void runRequest(String requestId, Runnable work) {
        REQUEST_ID.set(requestId);
        try {
            work.run();
        } finally {
            REQUEST_ID.remove(); // Clean up on the thread that installed the ID.
        }
    }

    public static void main(String[] args) throws Exception {
        try (ExecutorService executor = Executors.newSingleThreadExecutor()) {
            try {
                executor.submit(() -> runRequest("req-481", () -> {
                    System.out.println("invoice: " + REQUEST_ID.get());
                    throw new IllegalStateException("invoice rejected");
                })).get();
            } catch (ExecutionException failure) {
                System.out.println("request failed: " + failure.getCause().getMessage());
            }

            executor.submit(() -> {
                System.out.println("health: " + REQUEST_ID.get());
            }).get();
        }
    }
}
```

```text
invoice: req-481
request failed: invoice rejected
health: null
```

An inner scope needs a different rule. Suppose an invoice request temporarily binds a different ID while making a downstream call on the same thread. If the inner scope always removes the binding on exit, the outer invoice loses its ID. The inner scope borrows the slot, so it must restore the previous logical value instead of unconditionally clearing it.

```java
package com.example.threadlocal;

import java.util.Objects;

public final class NestedRequestIds {
    private static final ThreadLocal<String> REQUEST_ID = new ThreadLocal<>();

    private NestedRequestIds() {
    }

    public static String current() {
        return REQUEST_ID.get();
    }

    public static void withRequestId(String requestId, Runnable work) {
        Objects.requireNonNull(requestId, "requestId");
        Objects.requireNonNull(work, "work");

        String previous = REQUEST_ID.get();
        REQUEST_ID.set(requestId);
        try {
            work.run();
        } finally {
            if (previous == null) {
                REQUEST_ID.remove();
            } else {
                REQUEST_ID.set(previous); // Restore the outer scope's ID.
            }
        }
    }
}
```

This helper owns its key and never accepts a `null` ID, so `null` consistently means “no logical ID.” That convention does not work with every `ThreadLocal`. A key with a non-null initializer returns a value even when no caller previously set one, and a key that permits explicit `null` values cannot distinguish those values from an absent binding by looking at `get()` alone. Do not wrap somebody else's key and assume their semantics match yours.

Use `remove()` rather than `set(null)` when the intended result is no entry. Both can stop this entry from retaining a previously assigned object, but `set(null)` leaves a binding whose value happens to be `null`. After `remove()`, the next `get()` on the same thread runs initialization again unless that thread has already called `set()` for the key. That difference matters as soon as the key has an initializer.

**Key points**
- The component that owns the work owns the binding's cleanup.
- Use `finally` so an exception cannot skip cleanup.
- An inner scope restores the outer binding; an outer owner removes its own binding.
- `set(null)` and `remove()` do not have the same initialization semantics.

## Under the Hood

The OpenJDK 25 implementation keeps ordinary thread-local bindings in a `ThreadLocal.ThreadLocalMap` attached to `java.lang.Thread`. This is not a global map keyed by thread ID. Each thread has its own map, and a `ThreadLocal` instance is a key in each map where it has a binding. The map and its entries are implementation details, not APIs for application code.

When `new ThreadLocal<>()` runs, it creates a key. When a `static final` field is initialized directly with `new ThreadLocal<>()`, that key is created during initialization of the declaring class. It does not scan the pool or allocate a map for each worker. A worker acquires an ordinary thread-local map on its first operation that needs to store a binding, including a `get()` that initializes a missing value.

```mermaid
sequenceDiagram
    participant App as Request code
    participant Key as ThreadLocal key
    participant Thread as Current Thread
    participant Map as ThreadLocalMap
    App->>Key: set req-481
    Key->>Thread: Find thread and its map
    Key->>Map: Create or set entry
    App->>Key: get
    Key->>Thread: Find thread and its map
    Key->>Map: getEntry for key
    Map-->>Key: Entry holds req-481
    Key-->>App: Return req-481
    App->>Key: remove
    Key->>Thread: Find thread and its map
    Key->>Map: Remove and expunge entry
```
1. **Request code** calls `set("req-481")` on the **ThreadLocal key**. It passes the value, not a thread ID.
2. **ThreadLocal key** uses `Thread.currentThread()` to find **Current Thread** and obtains that thread's map.
3. **ThreadLocal key** installs the first entry in a new **ThreadLocalMap**, or sets the entry in the existing map. Either way, the map belongs to **Current Thread**.
4. **Request code** later calls `get()` on the same **ThreadLocal key**. The call can be in a helper several methods away.
5. **ThreadLocal key** finds **Current Thread** and its map again. Lookup uses the thread running the read, not the thread that last used the key.
6. **ThreadLocal key** asks **ThreadLocalMap** for the entry with that key. The map matches the identity of the `ThreadLocal` instance.
7. **ThreadLocalMap** returns the entry holding `req-481`, and **ThreadLocal key** returns that string to **Request code**.
8. **Request code** calls `remove()` in `finally`. **ThreadLocal key** finds **Current Thread** and its map once more.
9. **ThreadLocalMap** removes the entry and expunges it: it clears the value, frees the slot, and repairs the affected region of the table so other keys remain findable.

### How a lookup finds the entry

`ThreadLocalMap` stores entries in an array. Each `ThreadLocal` has an internal hash code that gives it a starting slot. If another key occupies that slot, the map checks successive slots until it finds the key or reaches an empty slot. This is *linear probing*: multiple keys can share a starting index, so a lookup must be able to walk past an occupied slot. Matching uses object identity, not `equals()`.

On a hit, `ThreadLocal.get()` returns the entry's value, including `null` if that is what the entry holds. On a miss, it calls the key's `initialValue()` and stores the result. The default initializer returns `null`; `ThreadLocal.withInitial(...)` supplies an initializer of your choice. A first read is therefore not necessarily passive: it can allocate the map, create an entry, and run application code.

`remove()` does not normally discard the whole map. It clears the matching entry and invokes the map's stale-entry cleanup for that part of the table. Repair matters because clearing one slot in a run of occupied slots could otherwise make a displaced key unreachable to a lookup that stops at the first empty slot.

### Why a weak key can leave a strong value

A *strong reference* keeps an object reachable as long as a live path to that reference exists. A *weak reference* does not, by itself, keep its referent alive. `ThreadLocalMap.Entry` extends `WeakReference<ThreadLocal<?>>`, so it holds the key weakly. It holds the value in an ordinary, strong field. These two reference strengths are independent.

If the key is a reachable `static final` field, the collector does not clear it merely because one request has finished. Forgetting to remove its binding can retain the last value on each live worker that touched it. Replacing a value for the same key can release the previous value, assuming no other references hold it, but the replacement is still retained.

If code creates a new key and drops its last strong reference, a garbage collection can clear the entry's key. The entry is now *stale*: it has a cleared key but may still have a value. The map does not register these weak references with a reference queue, a mechanism for receiving notifications about cleared references. Some later map operations discover and expunge stale entries while probing or cleaning the table. An idle worker does no such work, and a direct hit on another key need not scan the rest of the table.

```mermaid
flowchart LR
    Worker["Live worker"] -->|Strong| Map["ThreadLocalMap"]
    Map -->|Strong| Entry["Entry"]
    Entry -.->|Weak| Key["ThreadLocal key"]
    Entry -->|Strong while stored| Value["Request value"]
    Value -->|Strong while held| Data["Objects held by value"]
```
1. **Live worker** strongly references its **ThreadLocalMap**, even when it is waiting for the next task.
2. **ThreadLocalMap** strongly references each occupied **Entry** through its backing array.
3. **Entry** references the **ThreadLocal key** weakly. If no other strong path reaches the key, the collector can clear this reference.
4. **Entry** still strongly references **Request value**. Clearing the key does not clear this field.
5. **Request value** can strongly reference **Objects held by value**, such as a decoded request body. **Live worker** keeps those objects reachable through this chain only while all the strong links remain intact.

### See It Yourself

Run `LeakyRequestIdDemo` in a debugger with JDK sources attached. Break on the invoice task's call to `java.lang.ThreadLocal.set`, then step out of that call before inspecting the worker's `threadLocals` field. In the map's `table`, find the entry whose `value` is `req-481`. On the health check's `get()`, the thread and entry are the same.

Repeat with `CleanRequestIdDemo`, adding a breakpoint in `java.lang.ThreadLocal.remove`. Step past removal and inspect the map before the health task runs: the request entry is gone. The health task's own `get()` can then create a new entry with a `null` value. An existing map, or even an occupied slot, does not by itself prove that a request object leaked. Inspect what the entry actually retains.

**Key points**
- The map belongs to the current thread and is created only when needed.
- A missing `get()` can initialize and store a value.
- An entry holds its key weakly and its value strongly.
- A cleared key does not guarantee prompt cleanup of the value.

## What Breaks in Production

Not every bad binding produces an obvious exception. A stale request ID can make incident timelines misleading. A stale tenant ID, if used to select data, can send a query to the wrong tenant. Pass values that govern authorization or data routing through an explicit, validated boundary rather than assuming ambient state was populated correctly.

Retention tends to appear after load warms up the pool. For example, if 200 workers each retain a distinct 1 MiB buffer that is otherwise unreachable, the buffers alone account for 200 MiB of retained heap. That is arithmetic, not a performance measurement. A pool that grows during a burst can retain the high-water mark of the values on workers that stay alive after the burst. A single stable key holds at most one current value per thread, but creating fresh keys per request can leave multiple stale entries. There is no reliable stale-entry cleanup deadline.

A retained value can point to more than its visible fields suggest. An application-defined value on a container-owned thread can keep the application's class loader reachable. A class loader is the JVM object that loads and identifies classes; retaining an old one can also retain the classes and static state associated with an application that was redeployed. `remove()` releases the map's reference to the value, but it does not close a file, socket, or database connection held by that value. Give those resources their own explicit lifetime.

An asynchronous handoff introduces a different failure. It schedules work that may run later on another thread. Calling `get()` where the task runs reads the destination thread. It does not recover the value from the thread that submitted it. The wrong result can be `null` on a fresh thread, or an unrelated value on a dirty worker.

```mermaid
flowchart TD
    Submitter["Submitting thread"] --> Capture["Capture request ID"]
    Capture --> Queue["Queued task holds ID"]
    Queue --> Worker["Destination worker"]
    Worker --> Use["Pass ID to task code"]
    Use --> Done["Task finishes"]
```
1. **Submitting thread** has the current request ID and decides that the asynchronous work needs it.
2. **Capture request ID** copies the reference to the immutable string while the submitting thread still has the right binding.
3. **Queued task holds ID** keeps that string reachable until processing. Queue only the information the task needs so a backlog does not retain whole requests.
4. **Destination worker** takes the task from the executor. Its own thread-local bindings are irrelevant to the captured ID.
5. **Pass ID to task code** supplies the captured ID as an ordinary argument. The task does not install a binding on the destination thread.
6. **Task finishes** without leaving a new thread-local entry. The task and any result containing the ID still follow their ordinary reference lifetimes.

The first method reads the ID inside the task and can render a missing ID as `null`. The second reads the ID before submission and throws `NullPointerException` on the submitting thread if no ID is bound. The caller must invoke `renderCaptured` while the source binding is active. Keeping the capture small matters: substituting a mutable request object for the string shares the object, not a snapshot of it.

```java
package com.example.threadlocal;

import java.util.Objects;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;

public final class InvoiceRendering {
    private final ExecutorService executor;

    public InvoiceRendering(ExecutorService executor) {
        this.executor = Objects.requireNonNull(executor, "executor");
    }

    public Future<String> renderOnWrongThread(String invoiceNumber) {
        return executor.submit(
                () -> render(invoiceNumber, NestedRequestIds.current())); // Reads the thread executing the task.
    }

    public Future<String> renderCaptured(String invoiceNumber) {
        String requestId = Objects.requireNonNull(
                NestedRequestIds.current(), "no request ID bound");
        return executor.submit(
                () -> render(invoiceNumber, requestId)); // Uses the submitter's ID.
    }

    private static String render(String invoiceNumber, String requestId) {
        return "invoice=" + invoiceNumber + " request=" + requestId;
    }
}
```

If a library called by the task can only read a thread-local value, install the captured value inside the destination task and clean it up there. Removing the source thread's value cannot clear the destination's map. Choose the outer-owner or nested-restore rule based on who owns the destination binding, not on who submitted the task.

For a suspected memory leak, start with a repeatable workload and compare what remains after it stops. A heap dump is a snapshot of heap objects and their references. Inspect retained application objects and their paths from live threads; the worker-to-map-to-entry-to-value chain is the evidence. A thread dump shows stacks, not the objects stored in thread-local maps. A class histogram shows counts and sizes by class, not who retains particular objects. Treat a production heap dump as a sensitive, potentially disruptive diagnostic: it can contain request data and the dump itself can be large.

**Key points**
- Estimate retention from live workers, stored keys, and the object graphs behind values.
- Capture only the context an asynchronous task actually needs.
- Bind and clean up on the destination thread if it needs a thread-local API.
- Diagnose leaks by finding a retaining path, not just a large class count.

## What ThreadLocal Is NOT

Choose a mechanism by the lifetime and owner of the data. Convenience at the read site is not enough reason to tie an object to a thread.

```mermaid
flowchart TD
    Choice["What owns the data?"] -->|One call chain| Arg["Method argument"]
    Choice -->|Several concurrent threads| Shared["Explicit shared state"]
    Choice -->|One thread for bounded work| Local["ThreadLocal with cleanup"]
```
1. **What owns the data?** asks where the value is valid and who can say when it stops being valid.
2. For **One call chain**, a **Method argument** makes the dependency visible and lets the caller choose exactly what to pass.
3. For **Several concurrent threads**, **Explicit shared state** makes sharing intentional. Use immutable values or coordinate access to mutable values separately.
4. For **One thread for bounded work**, **ThreadLocal with cleanup** can serve a thread-bound API when ordinary arguments are impractical and you control both edges of the binding.

### Not a request store

`ThreadLocal` cannot know that an HTTP request has ended or that a single request now spans multiple threads. If a value belongs to a business operation, a parameter or small immutable context object usually describes its ownership better. If you need read-only context visible to synchronous callees for a bounded scope, Java 25's `ScopedValue` provides an API whose binding ends when the scoped call exits. Do not interpret that as propagation to arbitrary executor tasks.

```java
package com.example.threadlocal;

public final class ScopedRequestIdExample {
    private static final ScopedValue<String> REQUEST_ID = ScopedValue.newInstance();

    private static void logInvoice() {
        System.out.println("invoice: " + REQUEST_ID.get());
    }

    public static void main(String[] args) {
        ScopedValue.where(REQUEST_ID, "req-481").run(ScopedRequestIdExample::logInvoice);
        System.out.println("bound after request: " + REQUEST_ID.isBound());
    }
}
```

This prints `invoice: req-481` inside the call and `bound after request: false` afterward. The binding is read-only inside that scope; the API does not make an arbitrary object bound to it immutable.

### Not a propagation mechanism

`InheritableThreadLocal` can give a child thread an initial value from its parent at thread creation, if inheritance is enabled for the new thread. A task submitted to an existing worker does not create a new thread, so this mechanism does not give that task the submitter's current context. The default child value is the same object reference, not a copy of a mutable object. For task handoffs, prefer explicit capture.

A virtual thread, a Java thread scheduled by the JVM onto platform threads, has its own thread-local bindings. It does not see the locals of its *carrier*, the platform thread it happens to run on. Using one new virtual thread per task removes the particular contamination caused by reusing one worker across tasks, but a live virtual thread can still retain its values. Allocating a large per-thread cache scales poorly when the application has many concurrent virtual threads.

### Not a lock or a resource pool

Two threads can store the very same mutable object under the same key in their separate maps. The bindings are separate; the object is not. Assigning the object to a `ThreadLocal` creates no synchronization rule for changes to its fields.

A resource pool has an explicit borrow-and-return policy. A bounded pool can cap resource use independently of the number of threads. A `ThreadLocal` cache instead tracks the threads that touch it. Its size can follow the concurrency of the application, and removing an entry does not release a resource that requires `close()`.

**Key points**
- Prefer arguments for visible dependencies and bounded bindings for ambient context.
- Inheritance happens at thread creation, not task submission.
- Thread-local bindings neither synchronize shared objects nor close resources.

## Putting It All Together

For the invoice service, keep the ID at the request boundary and expose it only where you need it. The synchronous handler can use it for logging. An asynchronous renderer takes a captured ID as an argument. The health check never borrows the invoice's binding. More importantly, the boundary makes that behavior testable: the same worker must be clean after both success and failure.

```mermaid
sequenceDiagram
    participant Caller as Request source
    participant Worker as Request worker
    participant Scope as ID boundary
    participant Job as Render task
    Caller->>Worker: Dispatch invoice request
    Worker->>Scope: Bind req-481
    Scope->>Job: Submit with captured ID
    Scope-->>Worker: Clear ID on exit
    Caller->>Worker: Dispatch health check
    Worker-->>Caller: Health has no request ID
```
1. **Request source** dispatches an invoice request to **Request worker**, a thread the service may reuse.
2. **Request worker** enters **ID boundary**, which binds `req-481` to that thread before running the invoice work.
3. **ID boundary** submits **Render task** with the captured ID. The arrow is a submission, not a claim that rendering finishes before cleanup; the task can run before or after the invoice boundary exits.
4. **ID boundary** clears its binding before **Request worker** takes another request. **Render task** does not need that binding to remain installed.
5. **Request source** dispatches a health check to the same **Request worker**, reproducing the situation that exposed the original bug.
6. **Request worker** returns the health result without an invoice ID. It has no remaining invoice binding to read.

A same-worker regression check should fail within the bound scope and inspect the worker in a separate task. Checking from the calling thread tells you nothing about the worker's map. Also test that a nested operation restores the outer ID while the outer operation is still running; checking only after both scopes exit would miss a premature clear.

```java
package com.example.threadlocal;

import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class RequestIdLifecycleCheck {
    public static void main(String[] args) throws Exception {
        try (ExecutorService executor = Executors.newSingleThreadExecutor()) {
            IllegalStateException rejected = new IllegalStateException("invoice rejected");

            try {
                executor.submit(() -> NestedRequestIds.withRequestId("req-481", () -> {
                    NestedRequestIds.withRequestId("downstream-92", () ->
                            expectId("downstream-92"));
                    expectId("req-481"); // The nested scope must restore this ID.
                    throw rejected;
                })).get();
                throw new AssertionError("expected invoice failure");
            } catch (ExecutionException failure) {
                if (failure.getCause() != rejected) {
                    throw failure;
                }
            }

            executor.submit(() -> expectId(null)).get(); // Inspect the same worker.
            executor.submit(() -> NestedRequestIds.withRequestId("req-482", () ->
                    expectId("req-482"))).get();
            executor.submit(() -> expectId(null)).get();
        }
    }

    private static void expectId(String expected) {
        String actual = NestedRequestIds.current();
        if (!java.util.Objects.equals(expected, actual)) {
            throw new AssertionError("expected " + expected + ", got " + actual);
        }
    }
}
```

The check exits without output when it passes. It verifies the observable contract: the nested ID is visible inside its scope, the outer ID returns after the nested scope, and the next task sees no ID after either a failing or successful request. It does not prove that arbitrary values elsewhere in the application are collectible. For that, examine their retaining paths.

Start a design review by asking, “What ends this value's lifetime?” If the answer is a request, task, or method call, match the implementation to that boundary. Keep the key private, keep the value small, and make the final cleanup as easy to find in code as the initial `set()`.

**Key points**
- Install context at the boundary that can guarantee its removal.
- Pass a small, explicit value across a thread handoff.
- Test nesting, failure, success, and reuse of the same worker.
