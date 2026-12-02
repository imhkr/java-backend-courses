# Testing Asynchronous Code

A payments service accepts `POST /refunds`, records refund `R-104` as `PENDING`, and returns `202 Accepted`. A worker submits the refund to the payment provider and records `CONFIRMED` with the provider reference. The endpoint test passes even when the worker never runs: `202` says the service accepted the request, not that the refund happened.

The first attempt to test the worker sleeps for 200 milliseconds, then reads the refund row. It passes on a laptop and fails in CI when the database is busy. Increasing the sleep slows down every successful run and still cannot distinguish a delayed worker from one that failed.

Replace the sleep with a completion signal in the worker test. Hold the provider call at a known point, check that the result is still pending, then release the call and wait for the outcome. The test controls the order instead of hoping the scheduler picks it.

At the application boundary, the caller has no Java completion signal; it has a refund ID. There, the test checks fresh database reads until the row shows the promised result or a deadline expires. The same workflow needs two different kinds of evidence.

**An asynchronous test verifies work that can finish after the initiating call returns by observing a completion signal or a promised state change within a bounded time.**

## Choose the Evidence First

Start by asking what must be true when the test passes. For the refund endpoint, acceptance and completion are separate promises. To verify acceptance, check `202` and the refund ID. To verify completion, check the state and provider reference for that ID. A test that checks only acceptance cannot detect a worker that never starts.

A *completion signal* is an object the caller can wait on for a value or a failure. A `CompletableFuture<RefundReceipt>` is one such signal. Use it when the code under test returns it and its completion means what the test cares about. If the future completes when a task is merely queued, waiting on it does not prove that the provider accepted the refund.

*Polling* means reading observable state repeatedly until a condition holds. Use it when the caller has only an ID and a way to read state. Give it a deadline: the latest time at which the test will still accept the outcome. Poll a state that remains meaningful once reached. A poller can miss a short-lived `PROCESSING` state even if the service works correctly.

```mermaid
flowchart TD
    Start["Start refund"]
    Ack["Acceptance response"]
    Signal["Completion signal available"]
    State["State lookup by refund ID"]
    Wait["Wait for value or failure"]
    Poll["Poll for promised state"]
    Start --> Ack
    Start --> Signal
    Ack -->|"To verify completion, use the returned refund ID"| State
    Signal --> Wait
    State --> Poll
```

1. **Start refund** initiates one refund and gives the test one operation to follow.
2. **Acceptance response** is the immediate result when the entry point is HTTP. Check it if acceptance is part of the contract, but do not confuse it with a worker result.
3. **Completion signal available** describes an entry point that returns a future for the work itself. **Wait for value or failure** uses that future so the test hears about an exception as well as a successful receipt.
4. **State lookup by refund ID** describes an entry point whose result must be observed from outside the worker. **Poll for promised state** reads only that refund until it reaches the expected outcome or the deadline expires.

For a small test of business rules, an `Executor` that runs work on the calling thread, written as `Runnable::run`, removes the need to wait. An executor is the object that decides where a submitted task runs. The same-thread version is useful for rules such as translating a provider response, but it cannot reveal a test transaction that disappears on a worker thread or a task that waits for another task in the same pool. Use a real executor when the thread boundary is part of the behavior.

**Key points**
- Acceptance, task completion, and committed state are different promises.
- Wait on a future when its completion matches the promise under test.
- Poll by operation ID when committed state is the only observable result.

## Control the Order, Then Await the Result

Here is the part of the refund workflow that submits a request to the provider. The port is an interface the asynchronous wrapper calls; the tests supply a local implementation, not a network client. `submit` returns a future for the provider receipt, not for the later database update. Naming that boundary keeps the test from claiming more than it proves.

```java
package com.example.refunds;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;

public final class RefundSubmission {
    private final Executor executor;
    private final Provider provider;

    public RefundSubmission(Executor executor, Provider provider) {
        this.executor = executor;
        this.provider = provider;
    }

    public CompletableFuture<Receipt> submit(String refundId) {
        return CompletableFuture.supplyAsync(
                () -> provider.submit(refundId), executor);
    }

    @FunctionalInterface
    public interface Provider {
        Receipt submit(String refundId);
    }

    public record Receipt(String refundId, String providerReference) {}
}
```

The tempting test checks the right value, but the sleep provides no synchronization. `join()` waits for completion and can wait indefinitely if the worker never finishes. The sleep delays success without bounding that wait.

```java
package com.example.refunds;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

class SleepingRefundSubmissionTest {
    @Test
    void returnsProviderReceipt() throws InterruptedException {
        ExecutorService executor = Executors.newSingleThreadExecutor();
        try {
            var submission = new RefundSubmission(executor,
                    id -> new RefundSubmission.Receipt(id, "provider-883"));
            var result = submission.submit("R-104");

            Thread.sleep(200); // Wrong: elapsed time says nothing about completion.
            assertThat(result.join().providerReference()).isEqualTo("provider-883");
        } finally {
            executor.shutdownNow();
            assertThat(executor.awaitTermination(2, TimeUnit.SECONDS)).isTrue();
        }
    }
}
```

Use a *gate* to hold the worker at a known point. A `CountDownLatch` initialized to `1` is a one-use gate: `countDown()` opens it and `await()` waits for it. One latch signals provider entry; the other prevents the provider from returning a receipt until the test releases it. The provider-side timed wait is a safeguard, not the mechanism that establishes the order.

```mermaid
sequenceDiagram
    participant T as Test
    participant W as Worker
    participant G as Gate
    participant F as Future
    T->>W: Schedule provider task via executor
    W-->>T: Signal provider entry via latch
    W->>G: Await release with timeout
    Note over T,G: Success path assumes no gate timeout or interruption
    T->>F: Check not done
    T->>G: Open gate
    G-->>W: Let worker proceed
    W->>F: Complete with receipt
    T->>F: Call timed get
    F-->>T: Return receipt
```

1. **Test** calls `RefundSubmission.submit`; the executor schedules the provider task on **Worker**.
2. **Worker** signals **Test** that it reached the provider call. It cannot return a receipt while **Gate** is closed, whether or not it has already parked.
3. **Test** checks that **Future** is not done before opening **Gate**. If the worker-side wait times out or is interrupted, the future can instead complete exceptionally before release.
4. **Test** opens **Gate**, which releases **Worker** or lets it pass immediately if it arrives afterward.
5. **Worker** returns the receipt, completing **Future**. **Test** calls timed `get` and can receive the receipt whether completion happened before or after that call began.

```java
package com.example.refunds;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertThrows;

class RefundSubmissionTest {
    @Test
    void completesOnlyAfterProviderReturns() throws Exception {
        ExecutorService executor = Executors.newSingleThreadExecutor();
        var enteredProvider = new CountDownLatch(1);
        var releaseProvider = new CountDownLatch(1);

        try {
            var submission = new RefundSubmission(executor, refundId -> {
                enteredProvider.countDown();
                awaitRelease(releaseProvider);
                return new RefundSubmission.Receipt(refundId, "provider-883");
            });

            var result = submission.submit("R-104");
            assertThat(enteredProvider.await(2, TimeUnit.SECONDS))
                    .as("worker reaches the provider call")
                    .isTrue();

            assertThat(result).isNotDone(); // The provider cannot return yet.
            releaseProvider.countDown();

            assertThat(result.get(2, TimeUnit.SECONDS))
                    .isEqualTo(new RefundSubmission.Receipt("R-104", "provider-883"));
        } finally {
            releaseProvider.countDown();
            stop(executor);
        }
    }

    @Test
    void exposesProviderFailureThroughTheFuture() throws InterruptedException {
        ExecutorService executor = Executors.newSingleThreadExecutor();
        try {
            var providerFailure = new IllegalStateException("provider unavailable");
            var submission = new RefundSubmission(executor, refundId -> {
                throw providerFailure;
            });

            var result = submission.submit("R-105");

            var failure = assertThrows(ExecutionException.class,
                    () -> result.get(2, TimeUnit.SECONDS));
            assertThat(failure.getCause()).isSameAs(providerFailure);
        } finally {
            stop(executor);
        }
    }

    private static void awaitRelease(CountDownLatch gate) {
        try {
            if (!gate.await(5, TimeUnit.SECONDS)) {
                throw new IllegalStateException("test did not release provider");
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("provider wait interrupted", interrupted);
        }
    }

    private static void stop(ExecutorService executor) throws InterruptedException {
        executor.shutdownNow();
        assertThat(executor.awaitTermination(2, TimeUnit.SECONDS))
                .as("refund executor terminates")
                .isTrue();
    }
}
```

Check failure explicitly. In this test, timed `get` throws `ExecutionException` whose cause is the exact `IllegalStateException` the provider threw. If the provider throws a `CompletionException` with a cause, `get` instead uses that underlying cause. If `get` times out without observing completion, it throws `TimeoutException`; that does not tell you whether the provider failed.

Cleanup opens the gate even if an assertion fails. It then asks the executor to stop and checks that the worker exits. A Java thread interruption is a request, not a forced stop; the gate wait responds to it, but a real provider client also needs its own I/O timeouts. A timeout on the test thread cannot do that job.

**Key points**
- Use latches to arrange events, not sleeps to estimate their timing.
- Assert the successful receipt and the original failure through timed `get`.
- Release test gates and stop test-owned executors even when assertions fail.

## Under the Hood

Follow `CompletableFuture.supplyAsync(() -> provider.submit(refundId), executor)` in the worker test. `RefundSubmission` stores two references at construction: the executor and the provider. It creates no worker at construction. The test creates the executor before the first submission; its worker starts when work is submitted. Every accepted call to `submit` creates a new future for that call.

```mermaid
sequenceDiagram
    participant C as Caller
    participant A as CompletableFuture class
    participant F as Future instance
    participant E as Executor
    participant W as Worker
    participant P as Provider
    C->>A: Call static supplyAsync
    A->>F: Create incomplete future
    A->>E: Call execute with AsyncSupply
    E->>W: Schedule task
    E-->>A: Return from execute
    A-->>C: Return future
    W->>P: Invoke provider
    P-->>C: Signal provider entry via latch
    C->>F: Check not done
    C->>P: Release provider via latch
    C->>F: Call timed get
    P-->>W: Return receipt
    W->>F: Publish receipt and process waiters
    F-->>C: Return receipt
```

1. **Caller** invokes the static `CompletableFuture.supplyAsync` method. It creates an incomplete **Future** instance and an internal `AsyncSupply` task holding the supplier and that instance.
2. The static method passes the task to **Executor** through `Executor.execute`. The test's executor runs one task at a time. On the first submission it can hand the task to a newly created **Worker**; later tasks can wait in its queue.
3. The static method returns the future after `execute` returns normally. This diagram shows one schedule for the gated receipt test; **Worker** can start before the handle returns.
4. **Worker** runs `AsyncSupply.run`, which invokes the supplier and enters **Provider**. The provider signals its entry. **Caller** observes that signal, checks that the future is incomplete, and releases the provider before calling timed `get`.
5. If the outcome is not yet available, **Caller** can wait. In this test the supplier runs on **Worker**, not on the caller. After release, the provider may return before or after `get` begins.
6. **Worker** publishes the outcome on **Future** and processes the completion stack, waking parked waiters. `get` reads the outcome: it returns the receipt in the receipt test or throws `ExecutionException` in the provider-failure test. If the wait times out, `get` throws `TimeoutException` without stopping the worker.

In the JDK, `CompletableFuture` has a volatile result field. An incomplete future has no published result. Completion installs an outcome atomically; exceptional completion uses an internal wrapper to distinguish the exception from an ordinary value. The outcome stays available for later readers. There is no need to call `get` at the same instant the worker finishes.

When `get` finds an incomplete result and must wait, the JDK uses a `Signaller` entry on the future's internal completion stack to record the waiting thread. The caller can park, meaning it stops occupying the CPU while it waits. Completion processes the stack and wakes the waiter, which reads the published result. The waiting thread can also leave because it was interrupted or its time budget expired. This is not a loop that calls the provider again.

There is one failure before this request even has a returned handle. If a pool using a rejection policy that throws cannot accept the task, `Executor.execute` throws `RejectedExecutionException` back through `supplyAsync`. The provider never runs, and `submit` does not return a future. That differs from a provider failure, which happens after acceptance and is published on the future. An API that must report both cases the same way needs an explicit policy for translating submission failure.

Spring adds a separate boundary when you use `@Async`. A proxy is a Spring-created object that intercepts calls before they reach the target bean. With `@EnableAsync` in its default proxy mode, `AsyncAnnotationBeanPostProcessor` sets up asynchronous interception for eligible beans during bean creation. At run time, an eligible call through the proxy reaches `AnnotationAsyncExecutionInterceptor`, which chooses an executor and submits work that invokes the target method. A direct call from one method to another on `this` does not go back through that proxy. If you use `@Async` in production, a test that constructs the target with `new` cannot verify that interception. The explicit executor in this lesson needs no Spring proxy.

A Spring-managed JDBC transaction also has a thread boundary. Spring binds JDBC transaction resources to the initiating thread using `TransactionSynchronizationManager`. Submitting a task does not move that connection to the worker. The worker needs its own database transaction for any work that must commit together. It also cannot assume the submitting transaction has committed. In PostgreSQL, a worker that reads before the initial `PENDING` insert commits cannot see that row through an ordinary query. Starting dependent work after a successful commit solves the visibility ordering problem; it does not guarantee delivery if the process stops between commit and submission.

### See It Yourself

Set breakpoints in the refund test at `result.get`, in `CompletableFuture$AsyncSupply.run`, and in the provider lambda. Configure the debugger to suspend only the current thread. At the provider breakpoint, inspect the thread name and the latch state, then resume before the test budgets expire. Compare that thread with the one at `result.get`. For a cleaner view of the parked caller, use the failure test and deliberately pause the provider only briefly. The receipt test's latch already provides the ordering proof; the debugger is there to show which thread performs each action.

For a Spring integration test that writes the refund row, enable logging for the concrete transaction manager the test uses. The thread names distinguish the transaction that arranges the fixture from the transaction that persists the worker result. These are the logger categories for the two JDBC implementations:

```yaml
logging:
  level:
    org.springframework.jdbc.datasource.DataSourceTransactionManager: DEBUG
    org.springframework.jdbc.support.JdbcTransactionManager: DEBUG
```

**Key points**
- Submission hands a task to an executor; completion publishes that task's outcome later.
- A timed-out wait does not remove a task or stop a running worker.
- Spring's async proxy and JDBC transaction binding are separate mechanisms.

## Poll Committed State, Not an In-Memory Copy

When testing through HTTP, read the state a client or operator can actually observe. For the refund service, that means querying the row for the returned refund ID using a reader that does not share the worker's in-memory state. *Committed state* is data whose writing transaction has successfully ended and that a separate reader can observe under its transaction rules.

With PostgreSQL's default `READ COMMITTED` isolation, a new statement can observe commits that happened before that statement began. A single long `REPEATABLE READ` transaction keeps its earlier snapshot instead. A JPA persistence context, the set of managed entities associated with an entity manager, can also keep returning an already loaded entity. A fresh JDBC lookup without an enclosing test transaction avoids both surprises in this example.

```mermaid
flowchart TD
    Before["Check budget before read"]
    Read["Read refund by ID"]
    State["Record observation"]
    Fail["Report terminal failure"]
    Budget["Check budget after read"]
    Confirmed["Status is CONFIRMED?"]
    Pass["Confirm provider reference"]
    Pause["Wait before next read"]
    Timeout["Report timeout with last observation"]
    Before -->|"Time remains"| Read
    Before -->|"Budget spent"| Timeout
    Read --> State
    State -->|"FAILED"| Fail
    State -->|"Any other observation"| Budget
    Budget -->|"Budget spent"| Timeout
    Budget -->|"Time remains"| Confirmed
    Confirmed -->|"Yes"| Pass
    Confirmed -->|"No"| Pause
    Pause --> Before
```

1. **Check budget before read** allows a query only while time remains. **Read refund by ID** looks up just the operation under test. A query error propagates rather than becoming an observation.
2. **Record observation** saves the current outcome, including a missing row. `FAILED` stops the test immediately, even if the read used up the budget.
3. For every other outcome, **Check budget after read** rejects results observed after the deadline. The timeout reports the latest observation, even if it was `CONFIRMED`.
4. If time remains and the status is `CONFIRMED`, the probe returns the observation so the test can check the provider reference.
5. Otherwise, **Wait before next read** spaces out the queries without requesting a pause longer than the remaining budget. The probe checks the budget again before the next query.

Here is a bounded JDBC reader for a `refunds` table with `id`, `status`, and `provider_reference` columns. Invoke it after the request returns, outside a test-managed transaction, using the ID from the response. The sleep here spaces out observations; it is not the evidence of completion. A fast success returns after the first matching read.

```java
package com.example.refunds;

import java.time.Duration;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.springframework.jdbc.core.JdbcTemplate;

public final class RefundStateProbe {
    private final JdbcTemplate jdbc;

    public RefundStateProbe(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public Observation awaitConfirmed(String refundId, Duration timeout)
            throws InterruptedException, TimeoutException {
        long budgetNanos = timeout.toNanos();
        if (budgetNanos <= 0) {
            throw new IllegalArgumentException("timeout must be positive");
        }

        long started = System.nanoTime();
        Observation last = new Observation("NOT_READ", null);

        while (System.nanoTime() - started < budgetNanos) {
            List<Observation> rows = jdbc.query("""
                    select status, provider_reference
                    from refunds
                    where id = ?
                    """, (row, rowNumber) -> new Observation(
                            row.getString("status"),
                            row.getString("provider_reference")), refundId);
            last = rows.isEmpty() ? new Observation("MISSING", null) : rows.getFirst();

            if ("FAILED".equals(last.status())) {
                throw new AssertionError("Refund " + refundId + " failed: " + last);
            }
            long remaining = budgetNanos - (System.nanoTime() - started);
            if (remaining <= 0) {
                break;
            }
            if ("CONFIRMED".equals(last.status())) {
                return last;
            }

            // The next query, not the pause, decides whether the refund finished.
            TimeUnit.NANOSECONDS.sleep(
                    Math.min(remaining, TimeUnit.MILLISECONDS.toNanos(50)));
        }

        throw new TimeoutException("Refund " + refundId + " did not confirm within "
                + timeout + "; last observation: " + last);
    }

    public record Observation(String status, String providerReference) {}
}
```

Use an `id` that is unique for each test and a database constraint that makes it unique in the table. Pass expected provider data to your assertion rather than making the probe wait specifically for that value: if the refund is already `CONFIRMED` with the wrong reference, fail on the value immediately. A query error should also fail immediately. It is not evidence that the refund is still pending.

The probe checks an overall budget between queries and rejects a success observed after that budget. It cannot interrupt a JDBC call already in progress. Configure bounded connection acquisition and statement or driver timeouts for the test database. Otherwise a blocked query or an exhausted connection pool can prevent a nominally bounded poll from returning. Keep the polling interval large enough that parallel tests do not create a second workload that delays the worker they are watching.

Watch for test fixtures written inside a rollback-only test transaction. Your test thread can read its own uncommitted data, but the worker cannot; rolling back the test also does not undo commits made by a different thread. Commit fixture data before submitting work. During cleanup, wait for writers to finish before deleting their rows, or use isolated test data that a late write cannot corrupt for another test.

**Key points**
- Poll the smallest committed fact that proves the external promise.
- Report terminal failure, query errors, and deadline expiry as distinct outcomes.
- Bound each database read as well as the overall polling loop.
- Commit fixtures before workers read them and clean up after writers stop.

## What Asynchronous Testing Is NOT

```mermaid
flowchart TD
    Need["Choose the test question"]
    Order["Need to prove ordering"]
    Limit["Need to prove a service limit"]
    Stop["Need to prove work stops"]
    Proof["Gate and assert"]
    Load["Measure under controlled load"]
    Clean["Observe worker exit and effects"]
    Need --> Order
    Need --> Limit
    Need --> Stop
    Order --> Proof
    Limit --> Load
    Stop --> Clean
```

1. **Choose the test question** before choosing a duration or a waiting API. These three questions require different evidence.
2. **Need to prove ordering** leads to **Gate and assert**. Hold the earlier event, check that the later event cannot yet have happened, and release the earlier event.
3. **Need to prove a service limit** leads to **Measure under controlled load**. Define the traffic and environment before drawing any conclusion about latency or capacity.
4. **Need to prove work stops** leads to **Observe worker exit and effects**. Check that the worker acknowledges the stop and verify what remains visible outside the worker.

### Not a Fixed Delay

“Nothing changed after 200 milliseconds” is not evidence that nothing will change. To prove the worker has not produced a receipt *before the provider returns*, block the provider and inspect the future. To prove the worker must not submit an invalid refund at all, test the validation decision at a boundary you can observe. A finite window without an event does not establish its permanent absence.

### Not a Latency Benchmark

A two-second wait in a test is a failure budget, not the service's latency target. Whether the test passes can depend on scheduling, contention, and database startup. Conversely, a single successful refund says little about a service with a full executor queue. Under load, queued tasks consume time before they reach the provider, and provider calls can occupy every worker. If you need to verify rejection behavior, use a test executor with deliberately limited capacity and controlled tasks that hold its workers. Do not try to fill a production-sized queue by submitting as fast as possible and hoping to catch it full.

### Not a Cancellation Guarantee

`CompletableFuture.cancel(true)` can complete the handle as cancelled, but the `true` argument does not interrupt the supplier running through `CompletableFuture`. If the supplier has already called the provider, the refund may still be submitted. Likewise, `get` timing out leaves the supplier alone. If the application promises cancellation, define what that means before and after the provider receives the request. Test the worker's acknowledgement and the resulting state, not just `isCancelled()` on the handle.

**Key points**
- Use a controlled event to prove that another event cannot happen yet.
- Treat test deadlines as diagnostic bounds, not service performance claims.
- Verify cancellation where the work and its external effects actually happen.

## Putting It All Together

Keep the test suite small by giving each test one boundary. For `R-104`, the worker test controls the provider and checks the receipt. A second worker test checks that provider failure reaches the caller without being mistaken for a timeout. An application test submits a real request with a controlled provider and verifies `CONFIRMED` in the database. There is no reason for every endpoint validation test to wait for the entire asynchronous workflow.

```mermaid
flowchart LR
    Fixture["Commit test data"]
    Request["Submit refund request"]
    Accept["Check acceptance and ID"]
    Read["Await committed confirmation"]
    Receipt["Check provider reference"]
    Cleanup["Clean up after writers stop"]
    Fixture --> Request
    Request --> Accept
    Accept --> Read
    Read --> Receipt
    Receipt --> Cleanup
```

1. **Commit test data** makes any required fixture visible before a worker can read it.
2. **Submit refund request** enters through the same application boundary used by a client.
3. **Check acceptance and ID** verifies that the service accepted this exact request and provides the lookup key for the rest of the test.
4. **Await committed confirmation** uses independent reads for that ID and treats `FAILED` as terminal instead of waiting out the budget.
5. **Check provider reference** verifies that the worker saved the correct outcome rather than just moving the status forward.
6. **Clean up after writers stop** protects the next test from late writes. Arrange teardown to run even when any preceding check fails; the diagram shows the success path, not a reason to skip teardown on failure.

When a failure comes back, diagnose the boundary before adjusting a timeout. If the provider-entry latch never opens, look at submission, bean interception if used, and executor capacity. If `get` throws `ExecutionException`, inspect its cause. If the database reader stays at `MISSING`, check the ID and the initial commit. If it stays at `PENDING`, compare worker failures and transaction logs before deciding the service is simply slow.

In production, accepting work before it finishes creates a promise the application must be able to keep. A queue in an executor is memory inside one process; it cannot survive process loss. If `202` promises that a refund will still be attempted after a restart, persist the work before acknowledging it and test recovery through that persisted state. A passing test of a future or of one uninterrupted request cannot prove recovery.

**Key points**
- Test provider success and failure close to the worker; test committed outcomes at the application boundary.
- Use the last observed state to localize a failure before changing the budget.
- Match the integration test to the guarantee the service makes after returning `202`.
