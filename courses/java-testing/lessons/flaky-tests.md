# Flaky Tests

At 9:12, a pull request turns red because `DispatchServiceTest` expected one receipt and found none. The author changes nothing and reruns the job. At 9:18, the same commit is green. The team merges it, but nobody knows whether the test checked too soon or dispatch really lost a receipt.

The test waits 20 milliseconds after submitting work. On a quiet laptop, that usually gives the background thread enough time. On a busy CI worker, the test thread wakes up before the background thread runs. Adding another 100 milliseconds makes the failure rarer and every successful run slower. It still does not make the test wait for a receipt.

The team changes the service to expose a completion result that becomes available only after the receiver accepts the receipt. The test waits for that result with a deadline. Now it distinguishes two failures: the work did not finish in time, or the work finished with the wrong receipt. A passing run checks the same thing regardless of which thread gets scheduled first.

The team also changes how it handles the next red-then-green build. It keeps both results and records what differed between the runs. A successful rerun is useful evidence about the failure, not permission to forget it.

**A flaky test is a test that can pass and fail across runs of the same code without an intentional change to the behavior under test.**

## Find What the Test Does Not Control

A flaky result has two plausible explanations. The test might be making a false claim, such as “the receipt is missing” before dispatch has finished. Or the application might have an intermittent bug, such as dropping a receipt when two dispatches overlap. A rerun cannot tell these apart. First, write down the guarantee the test is supposed to check: “When dispatch reports success, the receiver has accepted exactly the requested receipt.”

Then look for the input the test treats as constant but does not control. **Shared state** is mutable data that more than one test can read or change. A static collection, a database table, and a JVM system property are shared at different scopes. A **schedule** is the order in which threads get to run. Time, generated data, and external service responses are also inputs, even when they are absent from the test method's parameter list.

```mermaid
flowchart TD
    A["Red then green"] --> B["Keep the first failure"]
    B --> C["Name the guarantee"]
    C --> D{"Did the test establish its preconditions?"}
    D -->|No| E["Fix the test setup"]
    D -->|Yes| F["Check the application guarantee"]
    D -->|Unknown| G["Capture the missing evidence"]
```

1. **Red then green** describes the observed results. It does not say which result was correct.
2. **Keep the first failure** preserves the assertion, stack trace, and relevant logs before a rerun can replace them.
3. **Name the guarantee** states what must be true and when. In this case, acceptance must precede the report of success.
4. **Did the test establish its preconditions?** asks whether the test had evidence that dispatch had reached the point at which the assertion was valid.
5. **Fix the test setup** is the next step if the answer is no. Waiting 20 milliseconds did not establish completion, so replace the sleep with a completion signal.
6. **Check the application guarantee** is the next step if the answer is yes. If dispatch reported success but the receipt was absent, investigate whether the application broke its promise.
7. **Capture the missing evidence** is the next step if the answer is unknown. Record the dispatch identifier and the events for submission, acceptance, and completion so you can compare their order next time.

Find the smallest setting that still fails. If a class passes alone and fails in the suite, run it with the class that last touched the suspected resource. If it fails only with parallel execution, try forcing the suspected overlap with explicit coordination. If failures cluster around midnight, pass in a clock and exercise the boundary directly. These experiments are more useful than a hundred identical reruns because each changes one condition and makes a prediction.

Do not confuse reproducible with reliable. A fixed test order can reliably hide a shared-state bug. A fixed random seed can keep a useful example repeatable while never exercising a troublesome input. Keep the failing input or order as a regression case, then remove the accidental assumption that caused the failure.

**Key points**
- A passing rerun does not distinguish a faulty test from an intermittent application bug.
- State the guarantee and the preconditions before changing waits or execution order.
- Reproduce a suspected dependency by varying one condition at a time.

## Replace the Sleep with a Completion Signal

In this example, dispatch hands a receipt to an in-memory receiver by adding it to a queue. That is the entire acceptance operation; no remote service or database is involved. `DispatchService` returns a `Future`, a Java handle that lets a caller wait for background work and receive either its result or its failure. The contract is that a successful `Future` means the receipt has already been added to the receiver.

Each Java block that declares a public type belongs in a file named after that type. The example uses one `ExecutorService` per test to run work on a background thread. The service receives that executor and the receiver through its constructor. The caller owns the executor and is responsible for closing it.

```java
package com.example.dispatch;

import java.util.Objects;
import java.util.Queue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;

public final class DispatchService {
    private final ExecutorService executor;
    private final Queue<String> receiver;

    public DispatchService(ExecutorService executor, Queue<String> receiver) {
        this.executor = Objects.requireNonNull(executor);
        this.receiver = Objects.requireNonNull(receiver);
    }

    public Future<String> dispatch(String orderId) {
        return executor.submit(() -> {
            receiver.add(orderId); // Acceptance must precede completion.
            return orderId;
        });
    }
}
```

Here is the wrong test. The concurrent queue safely supports operations from both threads. That solves a data-access problem, not an ordering problem: `poll()` can safely report an empty queue before the worker adds anything. Keep this version as a teaching example, not as an active test in the suite.

```java
package com.example.dispatch;

import java.util.Queue;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

final class SleepBasedDispatchTest {
    @Test
    void sendsReceipt() throws InterruptedException {
        Queue<String> receiver = new ConcurrentLinkedQueue<>();

        try (ExecutorService executor = Executors.newSingleThreadExecutor()) {
            DispatchService service = new DispatchService(executor, receiver);

            service.dispatch("order-42");
            Thread.sleep(20); // Elapsed time is not evidence of completion.

            assertEquals("order-42", receiver.poll());
        }
    }
}
```

The right test waits for the actual result. Its two-second **deadline** is the maximum time the test will wait in this call to `get`; it is not a delay it pays on every run. For this small in-process operation, use a deadline that leaves room for ordinary scheduler delays rather than one that purports to measure dispatch performance.

```java
package com.example.dispatch;

import java.util.List;
import java.util.Queue;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

final class DispatchServiceTest {
    @Test
    void reportsSuccessAfterReceiverAcceptsReceipt() throws Exception {
        Queue<String> receiver = new ConcurrentLinkedQueue<>();

        try (ExecutorService executor = Executors.newSingleThreadExecutor()) {
            DispatchService service = new DispatchService(executor, receiver);

            Future<String> completion = service.dispatch("order-42");
            String receipt = completion.get(2, TimeUnit.SECONDS); // Wait for the work.

            assertEquals("order-42", receipt);
            assertEquals(List.of("order-42"), List.copyOf(receiver));
        }
    }
}
```

```mermaid
flowchart TD
    A["Submit order-42"] --> B["Wait on Future"]
    B -->|Success| C["Check result and receiver"]
    B -->|Task failed| D["Inspect task exception"]
    B -->|Deadline elapsed| E["Investigate the missed deadline"]
```

1. **Submit order-42** hands work to the executor and returns the `Future` associated with that submission.
2. **Wait on Future** waits for that submission, not for an arbitrary amount of time. If the task has already finished, the call can return immediately.
3. **Check result and receiver** is the success path. The assertions check both the returned identifier and that the receiver contains exactly one receipt.
4. **Inspect task exception** is the path when the task throws. The failure is reported through `ExecutionException`, whose cause identifies what the task threw.
5. **Investigate the missed deadline** is the path when `get` throws `TimeoutException`. The test did not observe completion within its wait budget; the worker might already have finished by the time you investigate.
6. If the test thread is interrupted while waiting, `get` throws `InterruptedException`. If the `Future` is cancelled, `get` throws `CancellationException`. The test lets either exception propagate after executor cleanup.

The completion signal must cover the effect you assert. If a task merely submits a second task and then returns, waiting on the first `Future` does not establish that the second task ran. In a component test, expose or observe completion at the point where the effect becomes visible. If you only need to test the rules for constructing a receipt, test those rules without starting an executor at all.

**Key points**
- A thread-safe collection does not make an early read correct.
- Wait for the event that makes the assertion valid, with a bounded wait.
- Assert the effect as well as the returned value when both are part of the contract.

## Under the Hood

There are two execution mechanisms in this example: JUnit invokes the test method, and Java's executor invokes the task submitted by that method. Calling `dispatch` does not make JUnit aware of the executor. The link between the mechanisms is the `Future` that the test explicitly waits on.

When you run the class from a configured Maven build, the test runner uses the JUnit Platform to discover and execute tests. The Platform `Launcher` works with the Jupiter test engine, `JupiterTestEngine`, which recognizes the class's `@Test` method. Discovery represents the class and method as test descriptors; it does not run `dispatch`. During execution, Jupiter creates a fresh test class instance for the method under its default per-method lifecycle. That is separate from state held in static fields or another process. Neither the receiver nor the executor exists until this test method runs.

```mermaid
sequenceDiagram
    participant J as Jupiter
    participant T as Test
    participant S as DispatchService
    participant E as Executor
    participant W as Worker
    participant F as FutureTask
    participant C as Dispatch callable
    participant R as Receiver
    J->>T: Invoke test
    T->>S: dispatch("order-42")
    S->>E: submit(callable)
    E->>F: Create task wrapper
    E->>W: Start worker with task wrapper
    par Test thread
        E-->>S: Return Future
        S-->>T: Return Future
        T->>F: get(2, TimeUnit.SECONDS)
    and Worker thread
        W->>F: run()
        F->>C: call()
        C->>R: add("order-42")
        C-->>F: Return order-42
        F->>F: Store result and mark complete
    end
    F-->>T: Return order-42
    T->>T: Assert result and receiver, close executor
    T-->>J: Return normally
```

1. **Jupiter** invokes **Test**. The method creates the receiver and executor, then constructs `DispatchService`.
2. **Test** calls `dispatch`, which asks **Executor** to submit a callable, a unit of work that returns a value.
3. **Executor** creates **FutureTask**, a wrapper that can be run by a worker and can hold the eventual result for the submitting thread.
4. **Executor** starts the worker with the task wrapper, then returns the `Future` through **DispatchService** to **Test**. The `par` block shows that the worker may run the task before `submit` returns or after the test has entered `get`.
5. On the test thread, **Test** calls timed `get` on **FutureTask**. If the task is incomplete, `get` can wait for completion, time out, or be interrupted.
6. On the other thread, **Executor** uses **Worker** to run the submitted task. **Worker** enters `FutureTask.run`, which invokes the callable.
7. As part of that call, **Worker** adds `order-42` to the receiver. Then **Worker**, still executing inside **FutureTask**, publishes the returned identifier as the result.
8. **FutureTask** returns `order-42` to **Test** after completion. This is where the two paths join: the test can now check the receiver.
9. **Test** finishes its assertions and closes the executor. It returns to **Jupiter**, which records a successful test in this example. An uncaught assertion error or `ExecutionException` would fail the test; a failed assumption would abort it instead.

The executor returned by `Executors.newSingleThreadExecutor()` delegates to a `ThreadPoolExecutor` configured to run one task at a time. It does not start the worker when the test constructs the service. On submission, `AbstractExecutorService.submit` uses `newTaskFor` to wrap the callable in a `FutureTask`, then calls `execute` with that wrapper. For the first submission to this idle executor, `ThreadPoolExecutor` starts a worker with that task. Additional tasks submitted while the worker is occupied can wait in an unbounded `LinkedBlockingQueue`. The work queue holds tasks; the example's `ConcurrentLinkedQueue` holds receipts. They serve different purposes.

`FutureTask.run` calls the application's callable on the worker thread. On normal return, `FutureTask` stores the result and marks the task complete. If the callable throws, it records exceptional completion instead. Threads that wait for a result are tracked by the task; a waiting thread can be parked, meaning it need not consume CPU while it waits. Completion makes waiting threads eligible to run again. If completion comes first, `get` can read the completed state without parking. A scheduler delay can change which path is taken without changing the meaning of the test.

`Future.get` also supplies a **happens-before** relationship: Java guarantees that actions taken by the asynchronous computation are visible to actions after the corresponding `get`. In this test, the worker adds the receipt before it returns, and the test checks the receiver after `get` succeeds. The queue's thread safety permits the concurrent operations; the completion relationship establishes the order the test needs. `Thread.sleep` establishes neither that order nor an acknowledgment from the worker.

The exception boundaries matter when reading a CI report. A bad receipt fails an assertion on the test thread. An exception thrown by the callable does not propagate automatically to Jupiter. Here, `get` exposes it as an `ExecutionException`; without `get`, the test could still fail indirectly if an assertion detects the missing effect. If the test discards the handle, `FutureTask` can record a worker failure while Jupiter sees the test method return normally. That is one way to get a green result that never tested the operation you thought it did.

### See It Yourself

Run the good test under a debugger with breakpoints on the call to `completion.get`, on `receiver.add` inside the callable, and on the first assertion. Use breakpoints that suspend only the thread that hits them. Hold the test at `get`, let the worker finish, and resume the test: `get` returns a ready result. On another run, hold the worker at `receiver.add` and let the test enter `get`: the test cannot reach its assertions until the worker finishes. If you hold the worker past the deadline, `get` can throw `TimeoutException` while the worker is still suspended. Break on that exception to observe it, then resume both threads so the executor can close and Jupiter can report the failure. Use the debugger to observe ordering, not to judge whether two seconds is a good CI budget.

**Key points**
- Jupiter owns the test invocation; the executor owns the submitted task.
- `FutureTask` records the worker's result or failure and lets the test observe it.
- A successful `get` establishes ordering and visibility that a sleep does not.

## Make Time and State Explicit

An expiry check exposes another kind of hidden input. Suppose a receipt is valid strictly before noon and expired at noon. The wrong test builds a timestamp from the wall clock and hopes the application reads that clock soon enough. The right test supplies the time explicitly. `Clock` is Java's abstraction for obtaining the current instant; a fixed `Clock` always returns the instant you give it.

```java
package com.example.dispatch;

import java.time.Clock;
import java.time.Instant;
import java.util.Objects;

public final class ReceiptExpiry {
    private final Clock clock;

    public ReceiptExpiry(Clock clock) {
        this.clock = Objects.requireNonNull(clock);
    }

    public boolean isExpired(Instant expiresAt) {
        return !clock.instant().isBefore(expiresAt);
    }
}
```

```java
package com.example.dispatch;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;

import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

final class ReceiptExpiryTest {
    @Disabled("Illustrates a test that races the wall clock")
    @Test
    void usesAnExpirationJustAheadOfTheWallClock() {
        Clock clock = Clock.systemUTC();
        ReceiptExpiry expiry = new ReceiptExpiry(clock);
        Instant expiresAt = clock.instant().plusMillis(1); // Assumes no scheduling pause.

        assertFalse(expiry.isExpired(expiresAt));
    }

    @Test
    void expiresAtTheBoundary() {
        Instant expiresAt = Instant.parse("2026-06-01T12:00:00Z");
        ReceiptExpiry before = new ReceiptExpiry(
                Clock.fixed(expiresAt.minusNanos(1), ZoneOffset.UTC));
        ReceiptExpiry atBoundary = new ReceiptExpiry(
                Clock.fixed(expiresAt, ZoneOffset.UTC)); // Test the boundary exactly.

        assertFalse(before.isExpired(expiresAt));
        assertTrue(atBoundary.isExpired(expiresAt));
    }
}
```

A fixed clock controls the application's notion of the current instant. It does not accelerate an executor, expire a database record, or control a remote service's clock. If the rule is based on a local date, supply the relevant time zone too. If production SQL decides expiry using database time, a fixed Java clock tests Java's rule, not the database's. Either pass a reference instant into the SQL by design or test the database rule at its own boundary.

For shared state, use **isolation**: arrange that one test's setup, actions, and cleanup cannot change what another test observes. A fresh queue per method is cheap. A fresh database per method can be costly. A shared database can still support isolated tests if each test owns its rows and scopes its reads and cleanup to those rows. Adding a unique order identifier to an insert is not enough if the assertion later counts every order in the table.

```mermaid
flowchart TD
    A["Find the changing input"] --> B{"Who owns it?"}
    B -->|Wall clock| C["Pass a fixed Clock"]
    B -->|Test fixture| D["Create state per test"]
    B -->|External resource| E["Scope data and cleanup"]
    B -->|Process setting| F["Restore and serialize access"]
```

1. **Find the changing input** means identifying the value or resource that differed between a good and bad run.
2. **Who owns it?** distinguishes inputs you can provide directly from resources shared with other work.
3. **Pass a fixed Clock** makes a time-dependent rule repeatable without having to wait for an instant to arrive.
4. **Create state per test** gives each invocation its own objects so previous tests cannot leave values in them.
5. **Scope data and cleanup** gives each test a distinct portion of the external resource. The test queries and deletes only the data it owns.
6. **Restore and serialize access** applies when you cannot avoid changing a process setting. Restore the old value even after a failure, and prevent other tests from overlapping the change, including tests that read the setting.

When a Spring integration test sends an HTTP request to a running server, the server may handle it on another thread using its own transaction. Rolling back a transaction on the test thread does not undo a separate commit on the server thread. If the test expects rollback to be its cleanup, it may pass alone and pollute the next test. Give the request a test-owned identifier and clean up committed state explicitly after the server work finishes.

Process settings require different care. For example, restoring a JVM system property in `finally` handles failures in the test that changed it, but it does not stop another test from reading the temporary value. Where a legacy suite cannot avoid that property, a Jupiter `@ResourceLock` can coordinate tests using the same resource key and appropriate read or write access. It protects only cooperating tests in that execution, not test runs in other JVMs. Prefer passing the setting into the code over scheduling around a global variable.

**Key points**
- Supply a clock to test time-dependent rules at exact boundaries.
- Put setup, reads, and cleanup inside the same ownership boundary.
- Restoring shared state after a test does not protect tests running at the same time.

## What a Flaky Test Is NOT

```mermaid
flowchart TD
    A["First failing result"] --> B["Retry passes"]
    A --> C["Wait expires"]
    A --> D["Serial run passes"]
    B --> E["Keep both outcomes"]
    C --> F["Identify the missing event"]
    D --> G["Test what changed: overlap, order, or load"]
```

1. **First failing result** is the evidence you start with, not a diagnosis.
2. **Retry passes** means another attempt produced a different result. **Keep both outcomes** so the final job color does not erase the discrepancy.
3. **Wait expires** means a result was not observed within the test's budget. **Identify the missing event** before assuming the timeout itself was too short.
4. **Serial run passes** makes overlap worth investigating, but order, timing, and resource pressure may also have changed. **Test what changed: overlap, order, or load** before treating serial execution as a repair.

### Not a Failure That a Retry Fixed

Retries can collect evidence. They can reveal whether the same assertion fails again, whether the failure follows a particular worker, or whether the second attempt sees a different resource state. A retry does not restore a known baseline unless the test and runner actually reset it. A second dispatch could pass because the first attempt created data that the second one finds.

Keep the first failure visible in reports even if the final attempt passes. If you temporarily remove a flaky test from the required merge checks, keep running it in a separate job whose failures are reported but do not block merges. Give that decision an owner and an expiration date, and state which guarantee the required suite no longer checks. Otherwise the dependable part of the suite quietly shrinks.

### Not Always a Slow Test

A `TimeoutException` from `Future.get` says that the wait expired. It does not say whether the worker started, waited for a resource, or completed just after the deadline. Capture the phase that did not finish. For a dispatch check, timestamps for submission, worker start, acceptance, and completion can distinguish a backed-up executor from a worker stuck at the receiver.

Also separate the wait budget from the teardown budget. In the teaching example, the work is an in-memory queue insertion. In a test with network calls, `get` timing out does not cancel the task. `ExecutorService.close()` waits for termination, so a timed wait inside a try-with-resources block is not a deadline for the entire test. Give external operations their own timeouts, use cancellation where the task supports it, and arrange bounded teardown. An interrupt is a request the task must cooperate with, not a way to force it to stop.

### Not Necessarily a Test Bug

If two dispatches for the same order must produce only one receipt, a test that sometimes finds two receipts may be reporting a production race. A **race** is a bug in which correctness depends on the relative timing of operations. Making the test call dispatch twice in sequence can hide the race rather than fix it.

To exercise a specific overlap, a test can use a `CountDownLatch`, a Java coordination object that releases waiters when its count reaches zero. For a suspected check-then-write bug, pause the two operations after both read the old state, then let them proceed. Put deadlines on the coordination and ensure cleanup releases the waiters after a failure. Use that setup only when the application contract permits concurrent calls and the test can put the pause at the relevant boundary; releasing two threads from a common starting line does not guarantee they meet at the write.

**Key points**
- Use retries to gather evidence, not to turn a red result into a clean pass.
- A timeout limits one wait; it does not necessarily stop work or bound teardown.
- If overlap is part of the contract, test it rather than removing it.

## Putting It All Together

Treat a red-then-green result as an incident you can narrow down. Save the test's full name, exact commit, first failure, elapsed time, and the CI job or worker identifier. Add the details relevant to the hypothesis: test order for suspected state leakage, a seed and generated input for randomized data, or task events for a suspected scheduling problem. If you record elapsed durations in application diagnostics, use `System.nanoTime()` differences rather than subtracting wall-clock timestamps; the wall clock can shift during a run.

```mermaid
flowchart LR
    A["Preserve failing evidence"] --> B["Reproduce one condition"]
    B --> C["Fix the broken boundary"]
    C --> D["Run focused test"]
    D --> E["Run with original neighbors"]
    E --> F["Restore normal merge checks"]
```

1. **Preserve failing evidence** keeps what the first failure said and where it happened.
2. **Reproduce one condition** turns a broad symptom into an experiment: for example, make the test observe dispatch before the worker starts.
3. **Fix the broken boundary** means changing the code that breaks the guarantee, or changing the test so it waits for the point at which that guarantee applies.
4. **Run focused test** checks the repaired behavior with minimal noise.
5. **Run with original neighbors** checks the repair under the order, concurrency, or resource pressure that exposed the problem.
6. **Restore normal merge checks** removes temporary retry or quarantine rules after the required suite can check the guarantee again.

In a Maven module configured to run Jupiter tests, start with the affected test and then run the suite. Use the same profiles and environment settings as CI when they are relevant to the failure.

```bash
mvn -Dtest=DispatchServiceTest#reportsSuccessAfterReceiverAcceptsReceipt test
mvn test
```

If the focused run passes but the suite fails, do not move straight to a larger timeout. Compare which other tests use the executor, database, or process setting in question. Conversely, if the focused test fails because the worker never finishes, a suite run adds little until you understand that failure. Force the previously failing condition at the smallest useful scope and check that the old code fails for the reason you expect. Then run the repair under the original CI conditions as a separate check.

For `DispatchServiceTest`, the original defect was the missing link between “work submitted” and “safe to assert.” The completion handle supplies that link and exposes task failures that the sleep-based test discarded. For expiry, the defect was an uncontrolled input; supplying `Clock` removes it. Neither repair depends on a lucky rerun. Each makes the condition required for a valid assertion part of the test itself.

**Key points**
- Capture enough context to rerun the condition that failed, not just the test name.
- Verify the repair at the smallest scope, then under the original suite conditions.
- A reliable test controls its inputs or waits for evidence that its preconditions are true.
