# CompletableFuture

A checkout preview needs two answers before it can quote a total: the price of the items and the price of shipping. The original endpoint asks for the item price, waits for the answer, then asks for shipping. Neither service needs the other service’s answer. The customer pays for two waits when one would do.

Starting both calls together fixes the ordering problem. It creates a new one: when the answers come back, which thread calculates the total? If the calculation turns into a blocking call to a tax service, that thread may stop being available for the work it was meant to do.

Then shipping gets slow. The endpoint stops waiting after 300 milliseconds, but the shipping request is still running. From the customer’s point of view, the request is over. From the shipping service’s point of view, nothing has changed. Under load, that difference can fill every worker and leave fresh requests waiting behind requests whose callers have already gone away.

The design we want makes three decisions visible in code: what depends on what, where each action may run, and how long the caller will wait. It also keeps the lifetime of the computation separate from the lifetime of the underlying work.

**A `CompletableFuture` is a one-shot result that you can complete explicitly and use to trigger dependent actions when a value, failure, or cancellation becomes available.**

## Model the Dependencies First

A *stage* is a step whose outcome may arrive later. `CompletionStage<T>` describes how to attach dependent steps to an outcome of type `T`. `CompletableFuture<T>` implements that interface and adds ways to complete, cancel, and wait for the result. A *dependency graph* is the set of stages and the arrows that say which outcomes each step needs.

The checkout graph has two different kinds of arrows. Pricing and shipping can start independently, so the total needs to join two results. Tax needs the subtotal, so it belongs after the join. Independence is permission to run concurrently, not a promise: if both calls are submitted to a busy executor, they can still wait in its queue. An *executor* accepts tasks and decides when and where to run them.

```mermaid
flowchart TD
    A["Checkout request"] --> B["Item price"]
    A --> C["Shipping price"]
    B --> D["Subtotal"]
    C --> D
    D --> E["Taxed total"]
```
1. **Checkout request** supplies the cart ID to both **Item price** and **Shipping price**. Neither operation waits for the other.
2. **Item price** supplies the item amount to **Subtotal**. That result alone is not enough to calculate the subtotal.
3. **Shipping price** supplies the other amount to **Subtotal**. Once both values are available, the subtotal adds them.
4. **Subtotal** supplies the amount to **Taxed total**. The tax operation cannot start until that amount exists.

Use `thenApply` when the next step returns a plain value. Use `thenCompose` when the next step returns a stage and you want its eventual outcome rather than a stage nested inside another stage. Use `thenCombine` when two already-started stages must both succeed before you can compute a value.

The following class uses small, in-memory answers so you can run the graph without any services. Amounts are integer cents. The tax function submits its work separately to give composition a real asynchronous boundary; the arithmetic is only a stand-in for a call that needs the subtotal.

```java
package com.example.checkout;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class CheckoutQuote {
    private final Executor executor;

    public CheckoutQuote(Executor executor) {
        this.executor = executor;
    }

    public CompletionStage<Long> quote(String cartId) {
        CompletableFuture<Long> items = CompletableFuture.supplyAsync(
                () -> itemsInCents(cartId), executor);
        CompletableFuture<Long> shipping = CompletableFuture.supplyAsync(
                () -> shippingInCents(cartId), executor);

        return items.thenCombine(shipping, Math::addExact)
                .thenCompose(this::totalWithTax);
    }

    private CompletionStage<Long> totalWithTax(long subtotal) {
        return CompletableFuture.supplyAsync(
                () -> Math.addExact(subtotal, subtotal / 10), executor);
    }

    private static long itemsInCents(String cartId) {
        return "cart-42".equals(cartId) ? 2_400L : 0L;
    }

    private static long shippingInCents(String cartId) {
        return "cart-42".equals(cartId) ? 600L : 0L;
    }

    public static void main(String[] args) {
        try (ExecutorService workers = Executors.newFixedThreadPool(2)) {
            CheckoutQuote checkout = new CheckoutQuote(workers);
            System.out.println(checkout.quote("cart-42")
                    .toCompletableFuture().join());
        }
    }
}
```

The program prints `3300`. The two submissions happen before the join is declared, so either supplier can finish first. `thenCombine` does the addition only after both succeed. `thenCompose` invokes `totalWithTax` on success and links its result to the returned stage. The `join()` is at the command-line boundary: it waits so the program can print a result, not so one worker can make progress on behalf of another.

Returning `CompletionStage` tells readers that consumers are expected to compose the result, not call `complete` on it. It is not a hard ownership boundary: when the underlying object is a `CompletableFuture`, `toCompletableFuture()` can give callers that same object. If callers must not be able to complete the original, return `minimalCompletionStage()` for composition only or give them a separate future with `copy()`.

**Key points**
- Start independent work before combining its results.
- Use `thenApply` for a value, `thenCompose` for a stage, and `thenCombine` for two inputs.
- Put blocking waits at deliberate boundaries, not between dependent steps.

## Under the Hood

A *continuation* is an action registered to run after another stage completes. The key distinction is between registering a continuation and running it. For example, calling `thenApply` does not submit a task to an executor. It records a dependency if the input is incomplete, or may run the action before returning if the input is ready.

Consider `supplyAsync` followed by `thenApply`, with the worker deliberately held back until registration finishes. The names `AsyncSupply` and `UniApply` below describe OpenJDK 25’s implementation, not types an application should depend on.

```mermaid
sequenceDiagram
    participant Caller
    participant Pool as Executor
    participant Task as AsyncSupply
    participant Src as Source
    participant Node as UniApply
    participant Dep as Dependent
    Caller->>Pool: execute AsyncSupply
    Caller->>Src: register thenApply
    Src->>Src: push UniApply onto completion stack
    Pool->>Task: run on worker
    Task->>Src: publish value or failure
    Task->>Src: call postComplete
    Src->>Node: fire on worker
    Node->>Dep: complete with mapped value or failure
```
1. **Caller** calls `supplyAsync` with an **Executor**. The method creates **Source**, wraps the supplier in **AsyncSupply**, and submits that task. **Source** initially has no outcome.
2. **Caller** calls `thenApply` on **Source** before the supplier finishes. The method creates **Dependent**, which will hold the result of the mapping function.
3. **Source** links a `UniApply` completion node that holds the function and a reference to **Dependent**. That node is bookkeeping, not a queued task of its own.
4. **Executor** runs **AsyncSupply** on a worker. The task invokes the supplier on that worker.
5. **AsyncSupply** publishes the value or failure into **Source** and calls `postComplete` to process work waiting on that outcome.
6. **Source** fires the `UniApply` node on the same worker in this ordering. If the source succeeded, the node calls the mapping function. If the source failed, it skips the function and propagates the failure.
7. **Dependent** stores the mapped outcome or propagated failure. Its own waiting actions can now become eligible. A downstream action does not need a dedicated waiting thread.

### How an outcome becomes visible

OpenJDK stores the outcome in a volatile field named `result`. A `null` field means incomplete. A successful non-null value can be stored directly; a sentinel represents a successful `null`, and an internal `AltResult` represents a failure. Where multiple threads can race to complete a future, an atomic compare-and-set decides which outcome wins. A late call to `complete`, `completeExceptionally`, or `cancel` cannot replace an existing outcome. The exceptional-purpose methods `obtrudeValue` and `obtrudeException` can change what later readers observe without undoing actions that already used the previous outcome. A thread that observes the volatile publication can see writes by the publishing thread before that publication, along with writes from other threads that happen-before it. That does not make later mutations of the returned object safe.

Pending actions are held in a linked stack headed by another volatile field, `stack`. Registration and completion can race: a producer might publish its result just as a consumer tries to attach an action. The registration path checks for readiness and can help fire the action if completion has already occurred. The completion path drains eligible nodes through `postComplete`. The implementation coordinates claims on the action so that a race does not cause it to run twice. Do not infer a stable execution order for sibling actions from the stack: timing and concurrent registration also matter.

`thenCombine` tracks two source outcomes rather than one. Its action becomes eligible when both outcomes are available; a normal value is computed only if both succeeded. `thenCompose` adds a different kind of link: after the function returns another stage, the dependent adopts that stage’s outcome. If the inner stage is still incomplete, the implementation attaches a relay. No worker needs to sit in `join()` while the inner stage runs.

### Where the action runs

With non-async methods such as `thenApply`, a thread completing the source can run the action. A thread attaching the action to an already-completed source can run it inline instead. This is why the same mapping function may appear on a pool worker in one trace and on a request thread in another. Use non-async actions for short work that does not depend on a particular thread. A caller that was waiting in `join()` on the source can also help drain its continuations after observing completion. In particular, do not assume thread-local request data follows a stage across a handoff.

An async method such as `thenApplyAsync` submits the eligible action to an executor. An async method without an explicit executor uses the default asynchronous execution facility; for an ordinary `CompletableFuture`, that is normally the common `ForkJoinPool`. The common pool is shared with other work in the process. Passing an executor makes the choice explicit, but an executor can run tasks inline or reject them. The suffix `Async` means executor dispatch, not a guaranteed new thread.

There is no graph built at application startup. Each invocation of `quote` allocates its stages and registers its dependencies at run time. An application can create its executors once and reuse them across requests; it should not create a new pool for each graph. By contrast with a continuation, a thread that calls `join()` on an incomplete future may actually park. OpenJDK represents a waiting caller with an internal `Signaller` completion node and wakes it when the outcome is available.

### See It Yourself

Run this program from a thread named `main`, as the Java launcher does. A *latch* is a gate that a thread can wait at until another thread opens it. The latch makes the first registration happen before completion. Waiting for the mapped result makes the second registration happen after completion.

```java
package com.example.checkout;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class FutureThreadTrace {
    public static void main(String[] args) {
        CountDownLatch gate = new CountDownLatch(1);
        try (ExecutorService worker = Executors.newSingleThreadExecutor(
                Thread.ofPlatform().name("quote-worker").factory())) {
            CompletableFuture<Integer> source = CompletableFuture.supplyAsync(
                    () -> {
                        await(gate);
                        return 42;
                    }, worker);

            CompletableFuture<Integer> early = source.thenApply(value -> {
                printThread("before completion");
                return value + 1;
            });

            gate.countDown();
            early.join();

            source.thenApply(value -> {
                printThread("after completion");
                return value + 1;
            }).join();

            source.thenApplyAsync(value -> {
                printThread("explicit executor");
                return value + 1;
            }, worker).join();
        }
    }

    private static void await(CountDownLatch gate) {
        try {
            gate.await();
        } catch (InterruptedException failure) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Trace interrupted", failure);
        }
    }

    private static void printThread(String label) {
        System.out.println(label + ": " + Thread.currentThread().getName());
    }
}
```

```text
before completion: quote-worker
after completion: main
explicit executor: quote-worker
```

With JDK sources attached in your debugger, put a breakpoint on `CompletableFuture.postComplete` to see which thread drains the source’s pending actions. Then put one inside each lambda. The late non-async lambda runs inside the call to `thenApply`; it does not wait for another drain of the source.

**Key points**
- A future stores one outcome and a set of pending actions, not one thread per action.
- A non-async action may run on the completing thread or the registering thread.
- An async action dispatches through an executor once its input is ready.

## Keep Workers Available Under Load

A bounded thread pool limits its worker count and queue length. Its rejection policy determines what happens at saturation: `AbortPolicy` reports rejection, a discard policy can drop work silently, and a caller-runs policy can execute work outside the pool. But a bound also exposes bad dependency design. A task that waits for another task submitted to the same pool can hold the very worker that the second task needs.

```mermaid
flowchart TD
    A["Outer task"] --> B["Only worker"]
    A --> C["Inner task"]
    C --> D["Executor queue"]
    A --> E["Waiting in join"]
    E -->|Waits for completion| C
    D -->|Needs a free worker| B
    B -->|Held until join returns| E
```
1. **Outer task** occupies **Only worker** while it runs.
2. **Outer task** submits **Inner task** to the same executor.
3. **Inner task** enters **Executor queue** because **Only worker** is busy.
4. **Outer task** moves to **Waiting in join** without releasing **Only worker**.
5. **Waiting in join** cannot end until **Inner task** completes.
6. **Executor queue** cannot hand off **Inner task** until **Only worker** is free. That closes the cycle.

This failure is *thread starvation*: work that could advance the request cannot get a thread. It does not require a lock. The one-worker example makes it deterministic, but a bigger pool has the same problem when enough outer tasks occupy all the workers at once.

```java
package com.example.checkout;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;

public final class ShippingTasks {
    private final Executor executor;

    public ShippingTasks(Executor executor) {
        this.executor = executor;
    }

    public CompletableFuture<Long> blockingInsideWorker() {
        return CompletableFuture.supplyAsync(() -> {
            CompletableFuture<Long> shipping = CompletableFuture.supplyAsync(
                    () -> 600L, executor);
            return shipping.join(); // Wrong: holds a worker the inner task needs.
        }, executor);
    }

    public CompletableFuture<Long> composingWithoutWait() {
        return CompletableFuture.supplyAsync(() -> "zone-4", executor)
                .thenCompose(zone -> CompletableFuture.supplyAsync(
                        () -> shippingFor(zone), executor)); // Links outcomes.
    }

    private static long shippingFor(String zone) {
        return "zone-4".equals(zone) ? 600L : 900L;
    }
}
```

With a one-worker executor that queues submissions, `blockingInsideWorker` does not finish on its own. `composingWithoutWait` completes with `600`: the continuation submits the second task and returns, allowing the worker to take it from the queue. If there is no first result to compute, skip the first submission and submit the shipping task directly.

Use separate capacity limits when one dependency can harm another. Shipping calls should not consume every worker needed for pricing if shipping routinely stalls. Consider a fixed-size pool with a bounded queue for a blocking client. The dimensions below are examples, not tuning targets. Choose limits from the downstream capacity you are allowed to use and the queue time your endpoint can afford.

```java
package com.example.checkout;

import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

public final class ShippingExecutor {
    private ShippingExecutor() {}

    public static ExecutorService create() {
        return new ThreadPoolExecutor(
                8, 8, 0L, TimeUnit.MILLISECONDS,
                new ArrayBlockingQueue<>(32),
                Thread.ofPlatform().name("shipping-", 0).factory(),
                new ThreadPoolExecutor.AbortPolicy()); // Reject; do not pile up.
    }
}
```

With all eight workers busy and 32 tasks waiting, a further submission is rejected unless capacity frees up. `supplyAsync` can throw `RejectedExecutionException` at the call site when its initial submission fails; do not rely on an exception handler attached to a stage you never received. Handle rejection at the submission boundary and decide whether to fail the request or use a product-approved fallback. A policy that silently discards tasks can leave returned futures incomplete. A policy that runs tasks on the submitting thread can turn a supposed offload into blocking work on the request thread.

Measure queue wait separately from service time. A shipping call that needs 40 milliseconds once it starts can still miss a 300-millisecond endpoint budget by sitting in the queue. Count rejections and record the number of in-flight calls as well as queue depth. If a deadline has already expired before a queued call starts, skip the call where you control the task. A queue is useful for absorbing a short burst, not for storing work whose answer nobody can use.

**Key points**
- Do not block a worker waiting for dependent work scheduled to the same constrained pool.
- Bound downstream work and make overload visible at the submission boundary.
- Measure time spent waiting to start, not just time spent calling the dependency.

## Treat Failure and Time as Outcomes

A future finishes *exceptionally* when it stores a failure rather than a normal value. Success-only actions such as `thenApply` are skipped. At a blocking boundary, `join()` normally reports an exceptional outcome through an unchecked `CompletionException`; `get()` uses the checked `ExecutionException` and can also throw `InterruptedException` while waiting. A directly cancelled future reports `CancellationException` to a waiter.

There are three useful ways to react. `exceptionally` supplies a replacement value on failure and leaves success alone. `handle` maps either outcome to a new result. `whenComplete` observes an outcome and normally preserves it; it is not recovery. If its observer throws after a success, the returned stage fails, so keep diagnostic callbacks small and avoid letting them throw. In a callback that receives both a value and a failure, check the failure: a successful result may legitimately be `null`.

A *deadline* is the point after which the caller no longer wants the result. Decide whether a deadline belongs to the shared operation or to one caller. `orTimeout` completes the future exceptionally with `TimeoutException` if the timer wins. `completeOnTimeout` supplies a normal fallback if the timer wins. Both act on the receiver and return that same future. Neither promises to stop a supplier that has started.

```mermaid
flowchart TD
    A["Shared shipping result"] -->|Relay value or exceptional completion| B["Caller copy"]
    C["Caller timer"] -->|Try to complete with TimeoutException| B
    B --> D{"First outcome published to copy"}
    D -->|Shared result wins| E["Return value or relayed failure"]
    D -->|Timer wins| F["Return timeout failure"]
```
1. **Shared shipping result** can complete **Caller copy** with the original value or with a `CompletionException`, reusing one if the source already holds one. Direct cancellation of the source becomes a `CompletionException` caused by a `CancellationException`, not direct cancellation of the copy. The copy cannot complete the original through this link.
2. **Caller timer** can complete **Caller copy** with a timeout failure if the copy is still incomplete.
3. **First outcome** is decided by which completion actually publishes to **Caller copy** first. A later attempt in this race cannot overwrite it.
4. If the shared result wins, **Return value or relayed failure** gives this caller the value or the copy’s exceptional outcome.
5. If the timer wins, **Return timeout failure** gives this caller a `TimeoutException` outcome. The shared operation remains free to finish for other callers.

```java
package com.example.checkout;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Consumer;

public final class ShippingDeadline {
    public CompletableFuture<Long> changeSharedResult(
            CompletableFuture<Long> shared) {
        return shared.orTimeout(300, TimeUnit.MILLISECONDS); // Wrong for one caller.
    }

    public CompletableFuture<Long> limitCallerWait(
            CompletableFuture<Long> shared) {
        return shared.copy().orTimeout(300, TimeUnit.MILLISECONDS); // Private deadline.
    }

    public CompletableFuture<String> shippingMessage(
            CompletableFuture<Long> shared, Consumer<Throwable> reportFailure) {
        return limitCallerWait(shared)
                .whenComplete((amount, failure) -> {
                    if (failure != null) {
                        reportFailure.accept(causeOf(failure));
                    }
                })
                .handle((amount, failure) -> {
                    if (failure == null) {
                        return "Shipping: " + amount + " cents";
                    }
                    if (causeOf(failure) instanceof TimeoutException) {
                        return "Shipping estimate unavailable"; // Not free shipping.
                    }
                    throw new CompletionException(causeOf(failure));
                });
    }

    private static Throwable causeOf(Throwable failure) {
        if (failure instanceof CompletionException wrapped
                && wrapped.getCause() != null) {
            return wrapped.getCause();
        }
        return failure;
    }
}
```

The first method may be right when the timeout is the policy for the operation itself. It is wrong when another caller should still be able to receive the eventual answer. The second method limits only one caller’s view. The last method recovers only from a timeout. It preserves other failures rather than turning a broken pricing contract into a plausible-looking quote. Pass it a fast failure reporter: non-async callbacks on the timed future can run on the thread delivering the timeout.

`get(300, TimeUnit.MILLISECONDS)` is different again. It limits one blocking wait and throws `TimeoutException` from that wait; it does not complete the future exceptionally. Use it when a synchronous caller owns the wait. Use a timeout on a stage when downstream actions need to see the deadline as an outcome. Neither replaces time limits on the actual I/O. If a request has 80 milliseconds of its budget left, a second call should not receive a fresh 300 milliseconds just because it is a new stage.

**Key points**
- Use `whenComplete` to observe, `handle` to map both outcomes, and `exceptionally` to recover from failure.
- Put a caller-only timeout on a separate future, not on a shared result.
- A timeout on a future does not reclaim the resources used by an active call.

## What CompletableFuture Is NOT

```mermaid
flowchart TD
    A["Required guarantee"] --> B["Stop the work"]
    A --> C["First usable answer"]
    A --> D["Collect every outcome"]
    B --> E["Work owner"]
    C --> F["Explicit success policy"]
    D --> G["Retained input stages"]
```
1. **Required guarantee** is the behavior your endpoint promises. Choose it before selecting a combinator.
2. **Stop the work** goes to **Work owner**, because the component running the I/O or task must enforce interruption, cancellation, or a deadline.
3. **First usable answer** goes to **Explicit success policy**, because a terminal failure may arrive before any success.
4. **Collect every outcome** goes to **Retained input stages**, because a completion barrier does not hold a list of values or failures.

### Not a task or request cancellation handle

Calling `cancel(true)` on a `CompletableFuture` makes cancellation an exceptional outcome if the future was incomplete. For `CompletableFuture` itself, the boolean does not cause a running supplier to be interrupted. Cancellation also does not propagate upstream through arbitrary graphs. Cancelling a combined quote, for example, does not automatically cancel pricing and shipping.

If your code owns an executor submission, retain the `Future<?>` returned by `ExecutorService.submit`. Its `cancel(true)` can request interruption of a running task. Interruption is cooperative: the task or blocking API must respond to it. For a network call, prefer the client’s documented cancellation and time-limit mechanisms; issuing a cancellation locally is not proof that the remote service stopped processing the request. If nobody else owns the work, tie those mechanisms to your operation’s lifetime explicitly.

### Not a first-success policy

`anyOf` completes with the outcome of one input as soon as an input completes, including exceptional completion. A fast failure can therefore beat a slower valid answer. It also does not cancel losing inputs. `applyToEither` is not a way to guarantee that you wait for the first success despite a failure: the `CompletionStage` contract does not guarantee a normal outcome when only one input completes exceptionally.

If you truly need the first usable quote from replicas, define what “usable” means before letting a result win. Observe each input, complete a separate result on the first acceptable answer, and fail it only once there are no candidates left. Decide how to report multiple failures and whether to stop losing requests. Do not race replicas by default: duplicate calls spend downstream capacity, even when the user only sees one response.

### Not a collection of results

`allOf` is a *barrier*: it completes after all inputs finish, even when an input fails, and its result type is `CompletableFuture<Void>`. It does not return the values, collect all the exceptions, or fail immediately when the first input fails. If success of the entire batch is required, retain the inputs and read them in a success-only continuation after the barrier. Those reads do not park because all inputs have finished.

If you need partial results, first turn each input into a normal outcome that records either its value or its failure. The following code keeps the cart ID with each outcome and preserves input order. Recording a failure is not the same thing as recovering a quote; the caller still decides what to do with each failed entry.

```java
package com.example.checkout;

import java.util.List;
import java.util.concurrent.CompletableFuture;

public final class BatchQuotes {
    public record Outcome(String cartId, Long cents, Throwable failure) {}

    private final CheckoutQuote checkout;

    public BatchQuotes(CheckoutQuote checkout) {
        this.checkout = checkout;
    }

    public CompletableFuture<List<Outcome>> quoteAll(List<String> cartIds) {
        List<CompletableFuture<Outcome>> outcomes = cartIds.stream()
                .map(this::quoteOne)
                .toList();

        return CompletableFuture.allOf(
                        outcomes.toArray(CompletableFuture<?>[]::new))
                .thenApply(ignored -> outcomes.stream()
                        .map(CompletableFuture::join) // The barrier has finished.
                        .toList());
    }

    private CompletableFuture<Outcome> quoteOne(String cartId) {
        try {
            return checkout.quote(cartId)
                    .handle((cents, failure) -> new Outcome(cartId, cents, failure))
                    .toCompletableFuture();
        } catch (java.util.concurrent.RejectedExecutionException failure) {
            return CompletableFuture.completedFuture(new Outcome(cartId, null, failure));
        }
    }
}
```

Use this for a deliberately small batch. Creating thousands of futures and then calling `allOf` does not limit the number of tasks submitted. Likewise, if pricing has been submitted and shipping is rejected synchronously, recording the rejection does not undo the pricing call. If that matters, the code admitting the work needs to own cancellation or admit both operations under an explicit policy.

**Key points**
- Cancelling a future is not the same as interrupting a task or aborting I/O.
- `anyOf` races outcomes, not just successful values.
- `allOf` waits for completion; keep the inputs if you need their values or failures.

## Putting It All Together

For checkout, draw the graph before choosing method names. Submit pricing and shipping independently, add the two values with a short non-async action, and compose the tax call from the subtotal. Pricing and shipping are required for a real quote. If one fails, do not return a numeric total that makes the outage look like a discount.

```mermaid
flowchart TD
    A["Endpoint deadline"] --> B["Admit price and shipping"]
    B -->|Accepted| C["Combine subtotal"]
    B -->|Rejected| R{"Resolve pending caller response once"}
    C -->|Succeeded with time left| D["Compose tax call"]
    C -->|Failed| R
    D -->|Succeeded or failed| R
    A -->|Expired| R
    R -->|Quote succeeds within budget and wins| E["Publish quote"]
    R -->|Rejection, failure, or expiry wins| F["Report unavailable"]
```
1. **Endpoint deadline** sets one budget for the request, including time waiting for work to start.
2. **Admit price and shipping** submits both calls to executors that have explicit limits. The endpoint handles a rejected submission rather than assuming it has two futures.
3. When the calls are accepted, **Combine subtotal** waits for the two outcomes as a dependency, not as a blocked worker. If either input fails, the subtotal stage cannot produce a quote and the request goes to **Report unavailable**.
4. **Compose tax call** starts after the subtotal succeeds and uses the time left in the budget. Its failure also goes to **Report unavailable**.
5. **Publish quote** returns the total if the computation succeeds within the caller’s deadline.
6. If **Endpoint deadline** expires first, **Report unavailable** ends the caller’s wait. The code that owns the actual calls still enforces its own I/O limits or requests cancellation.

Keep the graph small enough to read from the method body. If both calls are cheap computations on data already in memory, ordinary synchronous code is easier to test and avoids creating futures just to pass values around. The graph pays for itself when independent work can overlap or when results already arrive asynchronously. It does not make a sequential dependency faster, and it does not add capacity to a slow downstream service.

Test the graph by controlling completions rather than guessing how long a scheduler will take. This program checks the subtotal from both arrival orders and verifies that a failed shipping result never reaches the subtotal function. The assertions use `AssertionError` explicitly, so no JVM assertion flag is needed.

```java
package com.example.checkout;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;

public final class QuoteGraphCheck {
    public static void main(String[] args) {
        checkSubtotal(false);
        checkSubtotal(true);
        checkShippingFailure();
    }

    private static void checkSubtotal(boolean shippingFirst) {
        CompletableFuture<Long> items = new CompletableFuture<>();
        CompletableFuture<Long> shipping = new CompletableFuture<>();
        CompletableFuture<Long> subtotal = items.thenCombine(shipping, Math::addExact);

        if (shippingFirst) {
            shipping.complete(600L);
        } else {
            items.complete(2_400L);
        }
        if (subtotal.isDone()) {
            throw new AssertionError("Subtotal must wait for both amounts");
        }
        if (shippingFirst) {
            items.complete(2_400L);
        } else {
            shipping.complete(600L);
        }
        if (subtotal.join() != 3_000L) {
            throw new AssertionError("Unexpected subtotal");
        }
    }

    private static void checkShippingFailure() {
        CompletableFuture<Long> items = CompletableFuture.completedFuture(2_400L);
        CompletableFuture<Long> shipping = new CompletableFuture<>();
        CompletableFuture<Long> subtotal = items.thenCombine(shipping, (price, fee) -> {
            throw new AssertionError("A failed input reached the subtotal function");
        });

        IllegalStateException outage = new IllegalStateException("Shipping unavailable");
        shipping.completeExceptionally(outage);
        try {
            subtotal.join();
            throw new AssertionError("Expected the shipping failure");
        } catch (CompletionException failure) {
            if (failure.getCause() != outage) {
                throw new AssertionError("Original cause was lost", failure);
            }
        }
    }
}
```

Then test the boundaries where threads and time matter: fill the executor with tasks held by a latch and verify that the next submission is rejected; complete a caller’s copy exceptionally and verify that the original can still complete normally. These tests separate graph correctness from timing behavior. In production, read queue wait, in-flight calls, timeout counts, and rejections together. A rise in caller timeouts with no drop in in-flight calls is a signal to investigate, not proof that timed-out calls keep running. Correlate each caller timeout with when its underlying call actually ends or releases its resources.

**Key points**
- Draw the dependencies, choose where actions run, and decide who owns each deadline.
- Test success and failure by controlling completions; test saturation separately.
- Treat a completed response and released downstream capacity as two different outcomes.
