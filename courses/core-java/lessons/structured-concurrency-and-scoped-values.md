# Structured Concurrency and Scoped Values

A product page needs two independent reads: a price and a stock count. The Java service starts both at once so a slow stock lookup does not postpone the price lookup. It needs both answers to render the page.

Then the pricing service starts failing. The request handler can report that failure, but the stock lookup it already started can keep running. During an outage, stock connections fill with work for pages that nobody will see. Starting the calls together was easy; deciding who stops them was the missing part.

Both reads also need the store ID, and their logs need the request ID. Together, those values are the *request context*: information that applies to this request rather than to a particular method. Passing it explicitly is a good default, but several helper methods in this service accept it only to pass it to the next method.

The revised service sets the context at the request boundary, then opens one task scope for the two reads. If either read fails, the scope asks any unfinished sibling to stop and waits for it to exit. The context remains available during that cleanup, then the previous context is restored.

**Structured concurrency gives related concurrent tasks one bounded lifetime, and scoped values let those tasks read caller-provided context without passing it through every method.**

## Keep Request Work Together

The thread that opens a *task scope* is its *owner*. To *fork* a subtask is to start work in that scope; to *join* is to wait for the outcome required by the scope’s policy. The owner then *closes* the scope, which ensures that every thread the scope started has finished before execution leaves the scope.

That last step is the difference from merely starting two asynchronous operations. With two independent task handles, the method that holds them must decide what to do with each handle on every exit path. For example, if it waits for the price first, a stock failure might go unnoticed while the price call is still blocked. With a scope, the two calls have a common owner and a common rule for completion.

```mermaid
flowchart TD
    Owner["Product page owner"] --> Scope["Product page scope"]
    Scope -->|Fork attempt| Price["Price read"]
    Scope -->|Fork attempt| Stock["Stock read"]
    Price -->|If outcome is published| Policy["Both reads required"]
    Stock -->|If outcome is published| Policy
    Policy -->|Both succeeded| Page["Build page"]
    Policy -->|A read failed| Cancel["Cancel unfinished work"]
    Page --> Close["Close scope before returning or throwing"]
    Cancel --> Failed["Join reports failure"]
    Failed --> Close
```

1. The **Product page owner** opens the **Product page scope**, making the two reads part of this request’s lifetime.
2. The owner calls `fork()` for the **Price read** and **Stock read**. The arrows do not prescribe which read runs or finishes first. If the first fork triggers cancellation quickly enough, the second fork need not start a thread.
3. **Both reads required** needs two published successes before the owner can **Build page**. One recorded failure is enough to **Cancel unfinished work** without a second outcome.
4. Both paths reach **Close scope before returning or throwing**. On the failure path, `join()` can report failure before a sibling exits, but the owner cannot leave the scope until all started children have exited.

Java calls the policy a `StructuredTaskScope.Joiner`. The default `StructuredTaskScope.open()` uses the policy shown here: wait for success from every subtask, or fail when a subtask fails. You can select a different joiner when only one result is required. The lifetime rule remains the same: finishing the join does not let the owner skip closing the scope.

Cancellation is a request to stop, not a forced stop. The scope uses *interruption*, Java’s notification to a thread that it should stop waiting or working. A child that ignores interruption can delay the owner even after the outcome is known. Structured concurrency makes that delay visible at the request boundary instead of letting the child silently outlive it.

Java 25 finalizes `ScopedValue`. `StructuredTaskScope` is still a preview API in Java 25, so using a task scope requires preview features at compilation and runtime. The `text` blocks containing `StructuredTaskScope` are Java source for that preview-enabled build; the `java` blocks compile without preview flags. Keep the task scope inside an implementation boundary if you do not want a published API to expose the preview type.

**Key points**
- Fork related work into one scope when it should finish with one owner.
- A joiner decides when the outcome is known; closing the scope ensures the started threads have exited.
- In Java 25, `ScopedValue` is final and `StructuredTaskScope` is preview.

## Bind Context, Then Fork

A `ScopedValue<T>` is a typed *key*, not a global variable holding one request’s data. A *binding* associates that key with a value for the duration of a call. Keep the key stable and bind a different value for each request. The key does not gain a setter, and another request using the same key does not replace your request’s binding.

```java
package com.example.productpage;

public record RequestContext(String requestId, String storeId) {
    static final ScopedValue<RequestContext> CURRENT = ScopedValue.newInstance();

    public static RequestContext current() {
        return CURRENT.get();
    }
}
```

The record holds two strings, so the context can be shared without coordinating updates. The binding itself does not make the object it points to immutable. If you bound a mutable map instead, two children could still race while changing it. Also, `get()` requires a binding: it throws `NoSuchElementException` outside the bound call. That is useful here because a missing store is a programming error, not a reason to pick a default store.

```mermaid
flowchart TD
    Entry["Request entry"] --> Bound["Bound call"]
    Bound --> Scope["Product page scope"]
    Scope --> Price["Price child"]
    Scope --> Stock["Stock child"]
    Scope --> Closed["Scope closed"]
    Closed --> Restore["Prior binding restored"]
```

1. **Request entry** supplies the request’s context to **Bound call**, which installs the binding before executing the service code.
2. **Bound call** opens **Product page scope**. The scope captures the binding that is active at that point.
3. **Product page scope** starts **Price child** and **Stock child**. Both inherit the captured binding and can read it without a context parameter.
4. **Product page scope** reaches **Scope closed** only after its started children have exited. Then **Prior binding restored** marks the end of **Bound call**; if there was no previous binding, the key is unbound again.

The service receives its two sources and a time budget through its constructor. The budget limits how long the scope can wait for an outcome before initiating cancellation; it does not set an upper bound on cleanup time. `awaitAllSuccessfulOrThrow()` selects the same policy as `open()` without arguments, but selecting it explicitly lets us use the overload that accepts a configuration.

`ProductPageService.java` (Java 25 preview):

```text
package com.example.productpage;

import java.time.Duration;
import java.util.concurrent.StructuredTaskScope;
import java.util.concurrent.StructuredTaskScope.Joiner;

public final class ProductPageService {
    @FunctionalInterface
    public interface PriceSource {
        int cents(String sku) throws InterruptedException;
    }

    public record Page(String sku, int priceCents, int availableUnits) {}

    private final PriceSource prices;
    private final BoundedStockSource.StockSource stock;
    private final Duration budget;

    public ProductPageService(
            PriceSource prices, BoundedStockSource.StockSource stock, Duration budget) {
        this.prices = prices;
        this.stock = stock;
        this.budget = budget;
    }

    public Page load(String sku, RequestContext context) throws InterruptedException {
        return ScopedValue.where(RequestContext.CURRENT, context)
                .call(() -> loadBound(sku));
    }

    private Page loadBound(String sku) throws InterruptedException {
        try (var scope = StructuredTaskScope.open(
                Joiner.<Integer>awaitAllSuccessfulOrThrow(),
                config -> config.withTimeout(budget))) {
            var price = scope.fork(() -> prices.cents(sku));
            var units = scope.fork(() -> stock.units(sku));
            scope.join();
            return new Page(sku, price.get(), units.get());
        }
    }
}
```

The SKU stays an explicit parameter because it is the subject of each operation. The store and request IDs are shared context. The two `fork` calls return `Subtask` handles, which expose the individual outcomes. They are not two independent waits: `join()` coordinates the wait, then `get()` reads a successful result. If `join()` throws, neither `get()` runs and try-with-resources still closes the scope.

Opening before binding is not equivalent. The following methods isolate the difference. The first method attempts to fork with bindings that differ from those captured at `open()`; the JDK rejects it with `StructureViolationException`. The second keeps the entire scope inside the call that establishes the binding.

`BindingOrder.java` (Java 25 preview):

```text
package com.example.productpage;

import java.util.concurrent.StructuredTaskScope;

public final class BindingOrder {
    private BindingOrder() {}

    public static String openBeforeBinding(RequestContext context)
            throws InterruptedException {
        try (var scope = StructuredTaskScope.open()) {
            return ScopedValue.where(RequestContext.CURRENT, context).call(() -> {
                var task = scope.fork(() -> RequestContext.current().requestId()); // Wrong: bindings changed.
                scope.join();
                return task.get();
            });
        }
    }

    public static String bindBeforeOpening(RequestContext context)
            throws InterruptedException {
        return ScopedValue.where(RequestContext.CURRENT, context).call(() -> {
            try (var scope = StructuredTaskScope.open()) { // Right: capture the active binding.
                var task = scope.fork(() -> RequestContext.current().requestId());
                scope.join();
                return task.get();
            }
        });
    }
}
```

**Key points**
- Bind context before opening the scope and close the scope before leaving the binding.
- Join once, then read successful `Subtask` results; `get()` is not a separate wait.
- Keep bound data immutable and pass operation-specific inputs explicitly.

## Under the Hood

Here is one possible successful execution of `ProductPageService.load`. The owner starts both children and reaches `join()` before either child finishes. That order is useful for seeing the wait, but a child can run as soon as it is started, including before the owner reaches the second `fork()`.

```mermaid
sequenceDiagram
    participant O as Owner
    participant V as ScopedValue
    participant S as Scope
    participant P as Price
    participant Q as Stock
    O->>V: Bind and enter call
    O->>S: Open and capture bindings
    O->>S: Fork Price
    S->>P: Start virtual thread
    O->>S: Fork Stock
    S->>Q: Start virtual thread
    O->>S: Join and wait
    P->>V: Get bound RequestContext
    V-->>P: Return context
    P-->>S: Publish price
    Q->>V: Get bound RequestContext
    V-->>Q: Return context
    Q-->>S: Publish stock
    S-->>O: Join completes
    O->>O: Read Subtask results
    O->>S: Close scope
    O->>V: Leave call and restore binding
```

1. **Owner** calls into **ScopedValue** to install the request binding and enter the service call.
2. **Owner** opens **Scope**. It captures the bindings active on **Owner** and starts the configured time budget.
3. **Owner** asks **Scope** to fork **Price**. **Scope** starts a virtual thread for the price read and gives **Owner** its result handle.
4. **Owner** asks **Scope** to fork **Stock**. **Scope** starts a separate virtual thread for the stock read and gives **Owner** another handle.
5. **Owner** joins **Scope**. In this execution it waits because neither read has finished.
6. **Price** reads **ScopedValue** on its own thread. **ScopedValue** returns the inherited context, and **Price** publishes the price to **Scope** through its subtask’s outcome.
7. **Stock** reads **ScopedValue** on its own thread and receives the same context reference. **Stock** publishes its own outcome to **Scope**.
8. **Scope** completes the join for **Owner**. **Owner** reads the two results from the `Subtask` handles and assembles the page.
9. **Owner** closes **Scope**, then leaves the **ScopedValue** call. The scope ends before the previous binding is restored.

### The binding is installed for the call

When `RequestContext` is initialized, `ScopedValue.newInstance()` creates the key. No request data is installed at class initialization or service construction. On each request, `ScopedValue.where(...)` constructs a `ScopedValue.Carrier` describing what to bind. Calling `Carrier.call(...)` installs the binding for the current thread while it invokes the supplied operation, and restores the previous bindings when that operation exits, even by exception.

In the JDK, bindings form a chain of snapshots. Lookup uses the key’s identity and finds the nearest active binding. If an inner call binds the same key, its binding takes precedence only inside that call. A small per-thread cache helps repeated lookups avoid walking the chain each time. Neither the chain nor the cache is an application-wide map keyed by request ID.

`StructuredTaskScope.open(...)` captures the current bindings, and the threads started by `fork(...)` inherit them. There is no need to copy a map or clone the `RequestContext` for each child. Each thread can read the same immutable binding and the same context reference. The scope enforces the binding boundary at fork time so that the bindings a child inherits match the scope it was opened under.

### The scope tracks threads and outcomes separately

`StructuredTaskScope` is the public interface. In the JDK, `StructuredTaskScopeImpl` uses an internal `ThreadFlock` to track the threads it starts and wait for their termination. A `Subtask` handle serves a different purpose: it exposes a task’s outcome. A task with no available outcome is not necessarily a thread that has already exited. That distinction matters most after cancellation.

For each fork that runs, the default thread factory creates an unstarted *virtual thread*, and the scope starts it. A virtual thread is a Java thread the JVM schedules on an operating-system-backed thread, called its *carrier thread*. That is unrelated to `ScopedValue.Carrier`, which describes bindings. When a virtual thread parks for a supported blocking operation, its carrier thread can run other work. If the virtual thread resumes on a different carrier, the scoped binding is still the same: it belongs to the virtual thread, not to whichever carrier happens to run it.

A child runs the supplied operation and can then publish its result or failure. If the scope has already been cancelled, the subtask can remain `UNAVAILABLE` even after its thread exits. A finishing child can call `Joiner.onComplete(...)` on its own thread. That is why a custom joiner must handle concurrent completions: the price and stock threads can report outcomes at nearly the same time. The owner does not poll the handles. `join()` waits for the scope’s completion or cancellation and obtains the policy’s outcome through `Joiner.result()` on the normal completion path.

Once a successful result is available, `Subtask.get()` reads it without waiting for another computation. Actions before the owner forks a subtask are visible to that subtask, and the result handoff makes its completed work visible to the owner. This does not order the two children’s actions with respect to each other. They still need coordination if they write to the same mutable object.

### Failure changes the wait, not the lifetime

If the **Price** child fails first, the all-required joiner records the failure and initiates cancellation without waiting for **Stock** to produce a result. The scope interrupts unfinished work. The owner’s `join()` reports a `StructuredTaskScope.FailedException` whose cause is the recorded failure. Which failure gets recorded can depend on completion order, not fork order. A failure can even trigger cancellation before the owner reaches the second fork.

An interrupted owner follows a different path: `join()` can throw `InterruptedException`. In either case, try-with-resources invokes `close()`. If work is still running, closing cancels it as needed and waits for the started threads to terminate. Only after that does the exception leave the scope block. Because the bound call wraps the entire block, cleanup in a child can still read the request context.

### See It Yourself

Compile the example in the last section. In a debugger, break at `ProductPageService.loadBound`, then at `ProductPageDemo.stockUnits`. Compare `RequestContext.current()` in the owner and the stock child; both see `req-42` on different threads. If you leave the debugger suspended long enough, the configured time budget may expire before you resume.

To observe the threads without a breakpoint, run the slow mode and take a Java thread dump, a snapshot of what the threads are doing. Run this from a writable directory, using `jcmd` from your JDK:

```bash
java --enable-preview -cp out com.example.productpage.ProductPageDemo slow-stock &
demo_pid=$!
sleep 1
jcmd "$demo_pid" Thread.dump_to_file -format=json "$PWD/product-page-threads.json"
wait "$demo_pid"
```

Look for `ProductPageService.loadBound` on the waiting owner’s stack and `ProductPageDemo.stockUnits` on the sleeping child’s stack. The fast price child may already be gone. The snapshot shows what is still running, not a history of everything the scope forked.

**Key points**
- Each request creates its own binding and scope; class initialization creates only the key.
- Child threads inherit bindings, publish outcomes, and may notify the joiner concurrently.
- Cancellation can end `join()` before an interrupted child has exited; `close()` still waits.

## Budget for Cancellation and Load

The budget in `withTimeout(...)` starts when the scope opens, not when the owner calls `join()`. If it expires before or during the join, the scope cancels and the join reports `StructuredTaskScope.TimeoutException`. The important production question is not just “when does the timeout fire?” It is “how long does the child take to exit after it fires?”

```mermaid
flowchart TD
    Deadline["Scope deadline expires"] --> Cancel["Scope cancels"]
    Cancel --> Child["Unfinished child is interrupted"]
    Cancel --> Join["Join reports timeout"]
    Join --> Close["Owner closes scope"]
    Close --> Check{"Has the child exited?"}
    Check -->|Yes| Return["Timeout reaches caller"]
    Check -->|No| Wait["Owner is still waiting"]
    Wait --> Check
```

1. **Scope deadline expires** causes **Scope cancels**, even if the owner has not reached `join()` yet.
2. Cancellation leads to **Unfinished child is interrupted** and **Join reports timeout**. Interrupting the child does not prove it has stopped.
3. After the join reports a timeout, **Owner closes scope** as part of leaving the try-with-resources block.
4. **Has the child exited?** determines whether **Timeout reaches caller**. If not, **Owner is still waiting** until the child finishes. The loop depicts the wait, not the owner repeatedly polling the child.

Swallowing `InterruptedException` is a direct way to defeat this design. A `BlockingQueue` is a queue that can wait for an item when empty. The wrong version below catches an interrupt from `take()` and goes right back to waiting. If nobody supplies another item, the child can keep its owner stuck in `close()`.

```java
package com.example.productpage;

import java.util.concurrent.BlockingQueue;

public final class StockWaitExamples {
    private StockWaitExamples() {}

    public static int ignoreCancellation(BlockingQueue<Integer> replies) {
        for (;;) {
            try {
                return replies.take();
            } catch (InterruptedException ignored) { // Wrong: retry the wait after cancellation.
                continue;
            }
        }
    }

    public static int respectCancellation(BlockingQueue<Integer> replies)
            throws InterruptedException {
        return replies.take(); // Right: let interruption end the wait.
    }
}
```

An outbound client also needs its own limits. If a page has 250 milliseconds left, a stock call should not begin an independent two-second wait. Pass the remaining time to the client where possible, and verify what its timeouts actually cover: waiting for a pooled connection, connecting, and reading the response can be distinct waits. A local interrupt is not proof that the remote server stopped work, and it does not undo a remote write.

Also budget the extra demand from forking. With 400 page requests in flight and two reads per page, the service can try to drive up to 800 reads at once. If the stock client only has 40 connections, creating more virtual threads does not create a forty-first connection. Without an explicit limit, excess work moves into a queue, where it spends time and memory waiting and may expire before it starts.

The join policy can change demand too. If two replicas serve equivalent price reads, you might race them and use the first *successful* answer. Java 25 provides `anySuccessfulResultOrThrow()` for that rule. One failure does not decide the result; one success requests cancellation of unfinished work. If both fail, the join fails. Use this selectively: it can send two requests to serve one page, and the winning answer cannot leave the method until the losing child exits.

`ReplicaPrices.java` (Java 25 preview):

```text
package com.example.productpage;

import java.time.Duration;
import java.util.concurrent.Callable;
import java.util.concurrent.StructuredTaskScope;
import java.util.concurrent.StructuredTaskScope.Joiner;

public final class ReplicaPrices {
    private ReplicaPrices() {}

    public static int firstAvailable(
            Callable<Integer> east, Callable<Integer> west, Duration budget)
            throws InterruptedException {
        try (var scope = StructuredTaskScope.open(
                Joiner.<Integer>anySuccessfulResultOrThrow(),
                config -> config.withTimeout(budget))) {
            scope.fork(east);
            scope.fork(west);
            return scope.join();
        }
    }
}
```

**Key points**
- A scope timeout starts cancellation; it is not a hard bound on when the caller gets control back.
- Propagate interruption and set time limits on the actual operations that can block.
- Forking more calls can trade latency for downstream load, even when the losing calls are canceled.

## What Structured Concurrency with Scoped Values Is NOT

```mermaid
flowchart TD
    Problem["Problem to solve"] --> Lifetime["Work outlives request"]
    Problem --> Capacity["Downstream is at capacity"]
    Problem --> Handoff["Receiver runs outside the binding"]
    Lifetime --> Job["Separately owned job"]
    Capacity --> Limit["Separate capacity limit"]
    Handoff --> Explicit["Explicit context handoff"]
```

1. Start with **Problem to solve**. Choose by what is missing, rather than opening another scope by default.
2. If **Work outlives request**, use a **Separately owned job** so the job has a lifetime independent of the response.
3. If **Downstream is at capacity**, use a **Separate capacity limit** shared across requests.
4. If **Receiver runs outside the binding** and needs the context, use an **Explicit context handoff**. A structured child that inherits the binding does not need one.

### Not a place for work that must outlive the request

Refreshing a search index after a product update is different from reading stock for the page being served. The index refresh may need to retry after the response, or after the process restarts. Give it a separately owned job and persist the work when delivery matters. Do not make the HTTP response wait for it merely because it was convenient to fork inside the request scope.

### Not a concurrency limit

A scope can keep the two reads for one page together, but each new request can open another scope. To cap concurrent stock calls in one service instance, you can share a wrapper with a `Semaphore`, a counter of permits that callers acquire before entering and release when they leave. This example rejects immediately when all permits are in use instead of adding a queue.

```java
package com.example.productpage;

import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.Semaphore;

public final class BoundedStockSource {
    @FunctionalInterface
    public interface StockSource {
        int units(String sku) throws InterruptedException;
    }

    private final StockSource delegate;
    private final Semaphore permits;

    public BoundedStockSource(StockSource delegate, int maxCalls) {
        if (maxCalls < 1) {
            throw new IllegalArgumentException("maxCalls must be positive");
        }
        this.delegate = delegate;
        this.permits = new Semaphore(maxCalls);
    }

    public int units(String sku) throws InterruptedException {
        if (!permits.tryAcquire()) {
            throw new RejectedExecutionException("Stock lookup capacity exhausted");
        }
        try {
            return delegate.units(sku);
        } finally {
            permits.release();
        }
    }
}
```

Reuse the wrapper across page requests and pass its `units` method as a method reference, such as `boundedStock::units`, when constructing `ProductPageService`. A new semaphore per page would limit only that page. Releasing the permit in `finally` covers both client failures and interruption. The limit applies to local calls through this wrapper, not to remote work that continues after a local call stops waiting.

### Not automatic context propagation everywhere

A scoped value is inherited by threads started in a structured task scope, not by an arbitrary executor submission or an HTTP request sent to another service. Pass the fields you need across those boundaries explicitly. A job payload may need a store ID, but it does not need the entire request context or the ability to read the caller’s active binding. Within the same call tree, use parameters when making a dependency visible is more valuable than removing repetitive arguments.

**Key points**
- Work that must survive the request needs its own owner and, when required, durable storage.
- Capacity limits are shared across requests; task scopes are usually not.
- Scoped values provide bounded context, not automatic propagation across arbitrary boundaries.

## Putting It All Together

Run the service with local sources so you can isolate scope behavior from network behavior. The normal run exercises both successful reads. The slow run requests a stock sleep longer than the configured budget, so the deadline interrupts the sleep and makes the timeout and cleanup paths observable without a remote dependency.

```mermaid
flowchart TD
    Build["Compile with Java 25 preview"] --> Run["Run the demo with preview"]
    Run -->|Normal| Normal["Print the assembled page"]
    Run -->|Slow stock| Slow["Stock requests a sleep longer than the budget"]
    Slow --> Snapshot["Optional thread dump during wait"]
    Slow --> Timeout["Interrupt stock and report timeout"]
```

1. **Compile with Java 25 preview** enables the task-scope API for these sources. **Run the demo with preview** enables it again at runtime.
2. With **Normal**, the two reads succeed and **Print the assembled page** shows the combined result.
3. With **Slow stock**, **Stock requests a sleep longer than the budget**. Take an **Optional thread dump during wait** before the deadline if you want a live snapshot.
4. The deadline causes **Interrupt stock and report timeout** independently of the dump. The stock read exits on interruption, and the owner reports the timeout after closing the scope.

`ProductPageDemo.java` (compile with the preview-enabled service):

```text
package com.example.productpage;

import java.time.Duration;

public final class ProductPageDemo {
    private ProductPageDemo() {}

    public static void main(String[] args) throws InterruptedException {
        boolean slowStock = args.length == 1 && "slow-stock".equals(args[0]);
        Duration budget = slowStock ? Duration.ofSeconds(30) : Duration.ofSeconds(5);

        var service = new ProductPageService(
                ProductPageDemo::priceCents,
                sku -> stockUnits(sku, slowStock),
                budget);

        var page = service.load("sku-42", new RequestContext("req-42", "store-7"));
        System.out.printf("%s: %d cents, %d in stock%n",
                page.sku(), page.priceCents(), page.availableUnits());
    }

    private static int priceCents(String sku) {
        requireFixture(sku);
        return 1299;
    }

    private static int stockUnits(String sku, boolean slowStock) throws InterruptedException {
        requireFixture(sku);
        if (slowStock) {
            Thread.sleep(Duration.ofMinutes(1));
        }
        return 8;
    }

    private static void requireFixture(String sku) {
        var context = RequestContext.current();
        if (!"store-7".equals(context.storeId()) || !"sku-42".equals(sku)) {
            throw new IllegalArgumentException("No fixture for " + context.requestId());
        }
    }
}
```

Place `RequestContext.java`, `BoundedStockSource.java`, `ProductPageService.java`, and `ProductPageDemo.java` under `src/com/example/productpage/`. The other Java examples can live alongside them but are not needed for the demo. Use the Java 25 JDK for both commands.

```bash
javac --release 25 --enable-preview -d out src/com/example/productpage/*.java
java --enable-preview -cp out com.example.productpage.ProductPageDemo
```

```text
sku-42: 1299 cents, 8 in stock
```

In the slow run, `Thread.sleep(...)` responds to interruption, so the stock child exits rather than sleeping for the remaining time. The demo lets the timeout exception reach `main` instead of mapping it to a response. In a service, do that mapping at the request boundary, after the scope has closed. Distinguish an exhausted budget from a failed dependency and from interruption of the request owner; they tell you different things about the system.

Use this design when you can state two rules clearly: which children must not outlive the request, and which results the response needs. Bind only the context those children actually share. Before shipping, exercise one branch failure and one timeout against the real downstream clients. The success path proves you can assemble a page; the failure paths prove you can stop spending resources on one you will not serve.

**Key points**
- Enable preview features at both compile time and runtime on Java 25.
- Keep the ownership order visible: bind, open, fork, join, close, then leave the binding.
- Verify cancellation with the real blocking clients, not just with the successful demo.
