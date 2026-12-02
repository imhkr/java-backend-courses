# Synchronizers: Latches, Semaphores and Barriers

At 09:00, a Java backend starts generating a price report. Three workers load the product, tax, and discount tables. The coordinator sleeps for two seconds before reading their results. Most mornings that works. One morning the tax query takes three seconds, and the report goes out without tax.

The next version replaces the sleep with a `CountDownLatch`: a counter that lets the coordinator wait until all three workers finish. The coordinator checks whether they succeeded before it publishes. A slow query delays publication if it finishes within the wait budget; if the wait times out, the coordinator aborts the report rather than publishing incomplete numbers.

During a backfill, several reports run at once. Each worker is correct on its own, but together they overwhelm the database. A shared `Semaphore` gives the workers four permits, where each permit represents permission to run one query. A worker that cannot acquire a permit immediately can wait briefly for one. If the timed acquisition returns `false`, the worker reports that query capacity was unavailable.

Later, the pricing team introduces several calculation rounds. Each worker computes prices for one part of the catalog, but no worker can start the next round until the others finish the current one. A `CyclicBarrier` makes that meeting point reusable, so the workers don't have to build a new coordination protocol for every round.

**A synchronizer is a concurrency primitive that lets threads wait for an explicit condition: work to finish, capacity to become available, or a group to reach the same point.**

## Choose the Condition

Start with the sentence that explains why a thread may proceed. If that sentence is vague, the choice of class won't fix the design. Ask who waits, who changes the condition, and whether the same group needs to do it again.

```mermaid
flowchart TD
    START["Why may this thread proceed?"]
    START -->|Work has finished| DONE["CountDownLatch"]
    START -->|Capacity is available| CAP["Semaphore"]
    START -->|Peers reached this round| ROUND["CyclicBarrier"]
```

1. **Why may this thread proceed?** Identify the condition independently of the threads or executor you use to run the work.
2. **CountDownLatch** fits “work has finished.” Workers signal completion without waiting for their peers. The coordinator waits for the count to reach zero, and the latch stays open afterward.
3. **Semaphore** fits “capacity is available.” A caller acquires a permit before using a resource and returns it when done. The same permits can be acquired again.
4. **CyclicBarrier** fits “peers reached this round.” Workers themselves wait at the meeting point. Once the configured number of workers arrives, they can proceed, and the barrier is ready for another round.

The distinction between completion and success is essential. “Three loads finished” says nothing about whether the database returned three usable tables. A latch counts signals, not outcomes. Likewise, a semaphore doesn't know what resource its permits represent, and a barrier doesn't check that the input to the next round is valid. In each case, your code supplies the meaning.

These classes also provide *memory visibility*: a thread that proceeds can see writes made by other threads in the order the API guarantees. Java describes that guarantee with a *happens-before* relationship. Actions before a `countDown()` call that contributes to bringing the count to zero happen-before actions after another thread successfully waits on the same latch. The worker must write the result **before** signaling. The same guarantee doesn't make it safe for several workers to mutate one ordinary `HashMap` at the same time. Give them separate result slots or use a collection designed for concurrent access.

| Class | What the constructor counts | Who waits? | What happens after success? |
|---|---|---|---|
| `CountDownLatch` | Completion signals still needed | Callers of `await()` may wait while the count is positive | The latch stays open |
| `Semaphore` | Initial permits available | Callers that can't acquire the requested permits | Returned permits become available again |
| `CyclicBarrier` | Participants needed in each round | Participants that arrive before the last one | The next round starts with a fresh count |

**Key points**
- Choose by the condition that lets a thread proceed, not by the number of threads.
- A latch counts down to zero; a semaphore tracks available capacity; a barrier counts arrivals per round.
- A successful wait gives a visibility guarantee, not proof of business success.

## Write the Contract in Code

The examples use three different contracts: a report waits for all its inputs, a database caller borrows capacity, and a group of pricing workers meets after each round. Give each condition its own object. That way a thread dump, a timeout, or a failed test points you toward the part of the contract that broke.

```mermaid
flowchart TD
    WORK["Input workers"] -->|Record a value or caught exception| OUT["Result slots"]
    WORK -->|Signal in finally| LATCH["Completion latch"]
    COORD["Report coordinator"] -->|Wait for zero| LATCH
    COORD -->|Read after await returns true| OUT
```

1. Each **Input worker** records a value or a caught exception in its own **Result slot**. If the loader throws an uncaught `Error`, the slot stays empty.
2. Each worker that starts signals the **Completion latch** in `finally`, after writing any outcome. The coordinator treats an empty slot as a failure.
3. The **Report coordinator** waits at the **Completion latch**. If the count does not reach zero in time, it exits without building the report.
4. After a successful wait, the **Report coordinator** reads the **Result slots**. It returns a report only if every input succeeded.

### Wait for Inputs With a Latch

Each loader returns the number of rows it read. The row counts stand in for loaded data so the example can focus on how workers hand results to the coordinator. Each worker writes a different array slot, and the coordinator reads those slots only after the latch opens. No concurrent collection is needed for that access pattern.

```java
package com.example.pricing;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

public final class ReportInputs {
    public record Input(String name, Callable<Integer> loadRows) {}
    public record Result(String name, int rows, Exception failure) {}

    private final ExecutorService executor;

    public ReportInputs(ExecutorService executor) {
        this.executor = executor;
    }

    public List<Result> load(List<Input> inputs)
            throws InterruptedException, TimeoutException {
        CountDownLatch finished = new CountDownLatch(inputs.size());
        Result[] results = new Result[inputs.size()];
        List<Future<?>> tasks = new ArrayList<>(inputs.size());
        boolean completed = false;

        try {
            for (int index = 0; index < inputs.size(); index++) {
                Input input = inputs.get(index);
                int slot = index;
                tasks.add(executor.submit(() -> {
                    try {
                        results[slot] = new Result(
                                input.name(), input.loadRows().call(), null);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        results[slot] = new Result(input.name(), 0, interrupted);
                    } catch (Exception failure) {
                        results[slot] = new Result(input.name(), 0, failure);
                    } finally {
                        finished.countDown(); // Publish the outcome before signaling.
                    }
                }));
            }

            if (!finished.await(2, TimeUnit.SECONDS)) {
                throw new TimeoutException("Report inputs did not finish");
            }
            completed = true;

            for (int index = 0; index < results.length; index++) {
                Result result = results[index];
                if (result == null) {
                    throw new IllegalStateException(
                            "No outcome for " + inputs.get(index).name());
                }
                if (result.failure() != null) {
                    throw new IllegalStateException(
                            "Could not load " + result.name(), result.failure());
                }
            }
            return List.of(results);
        } finally {
            if (!completed) {
                tasks.forEach(task -> task.cancel(true));
            }
        }
    }
}
```

Moving `countDown()` into `finally` prevents an exception from stranding the coordinator. It doesn't turn the exception into success: the coordinator checks the result separately. If submission fails partway through, the method exits and requests cancellation of the tasks it did submit. If an accepted task never starts, it cannot execute its `finally`; the coordinator still has a bounded wait.

The two seconds cover `await()`, not submission or cancellation. `cancel(true)` requests interruption; it neither proves the worker stopped nor reverses any database operation. For a request with an end-to-end deadline, budget time for submission and set a separate deadline on the database operation.

### Limit Query Concurrency With Permits

This method attempts to obtain one of four permits. The permit covers the entire query call, including any cleanup that must happen before the database can serve another caller. Use one shared gate for all callers subject to the same limit.

```java
package com.example.pricing;

import java.util.concurrent.Callable;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

public final class QueryGate {
    private final Semaphore permits = new Semaphore(4);

    public <Result> Result run(Callable<Result> query) throws Exception {
        if (!permits.tryAcquire(100, TimeUnit.MILLISECONDS)) {
            throw new TimeoutException("Query permit unavailable");
        }

        try {
            return query.call();
        } finally {
            permits.release(); // Only a successful acquisition reaches this block.
        }
    }
}
```

The 100 milliseconds limit the wait for a permit, not the query duration. This example uses a nonfair semaphore, which allows a newly arriving caller to acquire an available permit ahead of a waiter. If that trade-off doesn't fit, `new Semaphore(4, true)` requests fair ordering for blocking and timed acquisition at the semaphore's internal ordering points. The untimed `tryAcquire()` can still take an available permit ahead of waiting callers, even on a fair semaphore.

### Meet Between Pricing Rounds

A *party* is one arrival required at a barrier. Here, each of three workers writes its own price. The *barrier action* is the code the last arriving worker runs before the other workers can leave. In this example it adds the three prices together and publishes the total for the next round.

```java
package com.example.pricing;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.BrokenBarrierException;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

public final class PricingRounds {
    public static int run() throws InterruptedException, ExecutionException {
        int workers = 3;
        int[] prices = new int[workers];
        int[] total = {0};
        CyclicBarrier roundEnd = new CyclicBarrier(workers, () -> {
            int sum = 0;
            for (int price : prices) {
                sum += price;
            }
            total[0] = sum;
        });

        try (ExecutorService executor = Executors.newFixedThreadPool(workers)) {
            List<Future<?>> tasks = new ArrayList<>(workers);
            try {
                for (int index = 0; index < workers; index++) {
                    int slot = index;
                    tasks.add(executor.submit(() -> {
                        calculate(slot, prices, total, roundEnd);
                        return null;
                    }));
                }

                for (Future<?> task : tasks) {
                    task.get();
                }
                return total[0];
            } finally {
                tasks.forEach(task -> task.cancel(true));
            }
        }
    }

    private static void calculate(
            int slot, int[] prices, int[] total, CyclicBarrier roundEnd)
            throws InterruptedException, BrokenBarrierException, TimeoutException {
        for (int round = 0; round < 2; round++) {
            prices[slot] = 10 * (slot + 1) + total[0];
            roundEnd.await(2, TimeUnit.SECONDS); // No next round before publication.
        }
    }
}
```

Round one writes `10`, `20`, and `30`. The action publishes `60`. Round two writes `70`, `80`, and `90`, and `run()` returns `240`. Writes before a worker's `await()` are visible to the barrier action; the action's writes are visible to workers after they successfully return from `await()`. The main caller gets its own visibility guarantee from `Future.get()`.

The fixed pool has three threads for three parties. This blocking design needs enough execution capacity for all three parties to reach the barrier; a larger dedicated pool also works. The action also runs on a worker, not on a separate executor, so the sum is cheap and doesn't depend on any of the workers that are still waiting.

**Key points**
- Write a worker's outcome before signaling completion, and check it after waiting.
- Release a semaphore permit only after acquisition succeeds.
- Keep the barrier action short and provide enough execution capacity for every party.

## Under the Hood

`CountDownLatch` and `Semaphore` build on `AbstractQueuedSynchronizer`, usually shortened to *AQS*. It provides an integer synchronization state and a queue of waiting threads. Both classes use AQS in *shared mode*, which means more than one thread may pass when the subclass's condition allows it. The latch's condition is an open gate; the semaphore's condition is enough permits. `CyclicBarrier` uses a different design because it must track rounds, wake a group, and record whether that round failed.

```mermaid
sequenceDiagram
    participant C as Coordinator
    participant L as Latch
    participant S as Latch Sync (AQS)
    participant W as Worker
    C->>L: await
    L->>S: acquireSharedInterruptibly(1)
    S->>S: Acquire hook fails while count is positive
    S->>S: Queue and park the coordinator thread
    W->>W: Store result
    W->>L: Final countDown
    L->>S: releaseShared(1)
    S->>S: Release hook changes count from one to zero
    S-->>C: Unpark the queued coordinator thread
    S->>S: Retry acquire hook on the coordinator thread
    S-->>L: acquireSharedInterruptibly returns
    L-->>C: await returns
```

1. **Coordinator** calls `await()` on **Latch**, which calls `acquireSharedInterruptibly(1)` on its AQS **Sync**. The timed overload uses `tryAcquireSharedNanos`.
2. The latch's acquire hook fails while the count is positive. In this example, **AQS** queues and parks the coordinator thread instead of having it continuously poll.
3. **Worker** stores its result before making the final call to `countDown()` on **Latch**.
4. **Latch** calls `releaseShared(1)`. The latch's release hook changes the count from one to zero, so **AQS** signals the queued coordinator. Earlier decrements don't open the gate.
5. When **Coordinator** resumes, its existing AQS call retries the latch's acquire hook. The hook sees zero, `await()` returns, and **Coordinator** can read the published results. With multiple waiters, successful queued shared acquisitions propagate the signal.

### Latch: Zero Is a Permanent State

At construction, `CountDownLatch` creates its internal `Sync`, a subclass of `AbstractQueuedSynchronizer`, and sets AQS state to the initial count. It doesn't know which threads will wait; queue entries are needed only when callers cannot proceed. If `await()` finds state already at zero, the caller can proceed without joining the queue.

At run time, untimed `await()` calls `acquireSharedInterruptibly`; timed `await()` uses `tryAcquireSharedNanos`. AQS calls the latch's `tryAcquireShared` hook, which reports success only at zero. `countDown()` calls `releaseShared`, which invokes the latch's `tryReleaseShared`. The release hook uses a *compare-and-set* operation, an atomic update that succeeds only if the observed state still matches, to decrement the count. If two workers race to decrement, the one that loses the update reads the new count and retries. At zero there are no more decrements.

AQS uses `LockSupport.park` or its timed counterpart to suspend a waiter and `LockSupport.unpark` to let a waiter resume. An unpark is not a grant to pass. A thread can also wake without a signal, so the acquisition path checks the condition again. This is why a caller of `await()` sees one coherent contract despite several reasons for the underlying thread to resume.

### Semaphore: Waking Is Not Reserving

At construction, `Semaphore` selects an internal `FairSync` or `NonfairSync`. Both store the available permit count as AQS state. For the nonfair timed call in `QueryGate`, acquisition tries to atomically subtract one. If another caller wins the update, it recalculates against the new state. If there aren't enough permits, the timed shared acquisition path can queue the caller. It eventually acquires, times out, or gets interrupted.

On `release()`, the internal code atomically adds a permit and signals a waiter as needed. The waiter still has to acquire; the signal itself doesn't transfer ownership. Fair acquisition checks for queued predecessors before attempting to take permits. Fairness can reduce repeated bypass by newcomers, but it can also leave usable capacity idle when the next eligible caller needs more permits than are currently available.

A release also publishes writes: actions before `release()` happen-before actions after another thread successfully acquires a permit. But a semaphore with four permits allows four callers inside at once. The visibility guarantee is not mutual exclusion, which would mean at most one caller can enter the region.

### Barrier: A Generation Defines the Group

The constructor for `CyclicBarrier` sets the party count and the number of arrivals still needed. It stores the optional action and has a `ReentrantLock`, a `Condition`, and a `Generation` object. The lock serializes updates to the barrier's state. The condition lets a waiting party release that lock while it waits, so other parties can arrive. The generation identifies one round and records whether it is broken.

At run time, `await()` enters the private `dowait` method, acquires the lock, and captures the current generation. It checks whether the generation is already broken and then checks for interruption before decrementing the remaining count. A nonfinal arrival waits on the condition if the call is untimed or has time left; a nonfinal timed arrival with no time left breaks the generation and throws `TimeoutException` without a condition wait. A condition wait releases the lock and reacquires it before the party checks whether its generation advanced or broke.

The last arrival runs the action with the barrier lock held. If the action succeeds, `nextGeneration()` signals the waiters, restores the remaining count, and replaces the generation. The woken parties can't check the new state until the last arrival unlocks. If the action throws, the last arrival gets that failure, and the other parties are released with `BrokenBarrierException`.

A timeout or interruption that breaks an active generation also signals the other waiters. The party that breaks it receives `TimeoutException` or `InterruptedException`; peers see `BrokenBarrierException`. Check the initiating failure first. The peers' exceptions tell you the group could not proceed, not which worker caused it.

### See It Yourself

Set a breakpoint at the start of `CountDownLatch.countDown()` on the worker's final signal and configure it to suspend only that worker. Use a test with an untimed wait or a long timeout so the coordinator doesn't leave while you inspect it. Once the coordinator has reached `await()`, take a thread dump from another terminal by running `jcmd -l`, setting the shell variable `PID` to the target JVM's process ID, and then running `Thread.print`:

```bash
jcmd -l
jcmd "$PID" Thread.print
```

With a parked platform-thread coordinator, look for `CountDownLatch.await` in its stack. An untimed wait uses `AbstractQueuedSynchronizer.acquireSharedInterruptibly` and `LockSupport.park`; a timed wait uses `AbstractQueuedSynchronizer.tryAcquireSharedNanos` and `LockSupport.parkNanos`. Resume the worker and step into `releaseShared`. Then let the coordinator run: it returns from `await()` because the state reached zero, not just because it was unparked. For virtual threads, use `jcmd "$PID" Thread.dump_to_file /tmp/pricing-threads.txt` to include them in the dump.

**Key points**
- AQS state holds the count or permit balance; the queue holds threads waiting to retry.
- A signal allows a thread to run again; the thread still checks the condition.
- A barrier tracks a generation so waiters can tell a successful round from a broken one.

## Design for Failure Under Load

A synchronizer turns a dependency into an explicit wait. That makes the wait easier to reason about, but it doesn't remove the dependency. If a database call slows from milliseconds to seconds, each admitted call holds a permit longer. Waiters pile up unless something caps the wait, the backlog, or both.

```mermaid
flowchart TD
    CALL["Query request"] --> GATE["Permit wait"]
    GATE -->|Permit obtained| QUERY["Run query"]
    GATE -->|Wait budget expires| REJECT["Report overload"]
    QUERY -->|Success or failure| RETURN["Return permit"]
```

1. A **Query request** enters **Permit wait** before it starts any database work. Moving the wait ahead of the query protects the database rather than letting the overload reach it first.
2. If **Permit wait** succeeds, the request enters **Run query** and keeps the permit until the protected operation exits.
3. If the wait budget expires, **Permit wait** leads to **Report overload**. The request never acquired a permit and must not return one.
4. **Run query** reaches **Return permit** on success or failure. Only this path had a permit to give back.

### Don't Release a Permit You Didn't Acquire

This version looks balanced because it has both `acquire()` and `release()`. It isn't. If a waiting caller is interrupted before it acquires a permit, the `finally` block adds a permit anyway. A gate configured for four concurrent queries can now admit five. Repeated cancellations can corrupt the limit further.

```java
package com.example.pricing;

import java.util.concurrent.Callable;
import java.util.concurrent.Semaphore;

public final class IncorrectQueryGate {
    private final Semaphore permits = new Semaphore(4);

    public <Result> Result run(Callable<Result> query) throws Exception {
        try {
            permits.acquire(); // Can throw before taking a permit.
            return query.call();
        } finally {
            permits.release(); // Wrong: this path may have acquired nothing.
        }
    }
}
```

`QueryGate` takes the permit before entering `try`, so failure to acquire never reaches `release()`. `Semaphore` doesn't track permit ownership or enforce the initial count as a maximum. That flexibility allows an intentional handoff between threads, but it also means the semaphore cannot detect this mistake for you.

### Count Runnable Parties, Not Submitted Tasks

A pool with two workers cannot run three parties that all wait at the same barrier. The first two occupy both pool threads and wait for the third. The third is in the executor's queue and can't start. Changing the order of submissions doesn't help. This is *thread starvation*: the task that could make progress has no thread available to run it.

```java
package com.example.pricing;

import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

public final class UndersizedPricingPool {
    public static List<Future<Integer>> run() throws InterruptedException {
        CyclicBarrier roundEnd = new CyclicBarrier(3);
        Callable<Integer> party = () -> roundEnd.await(1, TimeUnit.SECONDS);

        try (ExecutorService executor = Executors.newFixedThreadPool(2)) {
            return executor.invokeAll(List.of(party, party, party)); // Third cannot arrive in time.
        }
    }
}
```

The timeout prevents a permanent hang in this example. The party whose wait expires breaks the generation; the other calls fail instead of completing a round. `PricingRounds` uses a dedicated pool with enough threads. In a shared pool, sizing for a single group isn't enough: two groups can each occupy part of the pool and wait for their own queued members. If tasks need the same executor to produce work they wait for, check that dependency too.

### Give Each Wait an Owner and a Budget

Measure permit wait separately from query duration. Track timeouts, how many calls are in flight, and queue depth when the executor exposes it. Otherwise, a healthy-looking database latency metric can hide requests spending most of their time waiting to enter. A semaphore caps active work, not how many callers may wait. Virtual threads can make waiting cheaper, but the waiting requests still retain memory and consume deadline budget.

Keep independent limits independent. Four permits on each of six application instances allow up to 24 simultaneous queries from those instances. That may be fine, but it isn't a database-wide limit of four. A per-instance gate only protects a global dependency if you account for replica count and other clients.

Assign one owner the job of stopping a failed batch. A party that fails before it reaches `await()` does not notify the barrier. Use a bounded wait, observe the worker failure, and cancel the remaining work. Don't call `reset()` while workers from the failed round can still arrive: they could enter the new generation and be counted as if they belonged to a restarted run. Stop or join the old group before starting another, preferably with a new barrier.

**Key points**
- A permit leak can shrink capacity; an extra release can silently increase it.
- A barrier cannot make progress if the missing party cannot get execution time.
- Bound and measure waiting separately from work, and handle the failure that started the cascade.

## What Synchronizers Are NOT

These primitives answer narrow questions. Making one answer a different question usually creates a second protocol that the class cannot enforce.

```mermaid
flowchart TD
    NEED["What else must the code know?"]
    NEED -->|A result or failure| FUTURE["Future"]
    NEED -->|Who owns the critical section| LOCK["ReentrantLock"]
    NEED -->|A changing set of parties| PHASER["Phaser"]
```

1. **What else must the code know?** Identify the outcome, ownership, or membership rule that the original synchronizer doesn't represent.
2. **Future** represents the outcome of one task. Choose it when the caller needs to obtain a value or observe a failure rather than merely count a completion signal.
3. **ReentrantLock** grants an owning thread exclusive access to a critical section, a region that only one thread may execute at a time. Choose it when ownership matters.
4. **Phaser** coordinates rounds with parties that can register and deregister. Choose it when the number of participants legitimately changes between rounds.

### Not a Result Channel

If the coordinator already has one `Future` per input and only needs to join those tasks, the latch may duplicate what it already knows. `Future.get()` returns a value or reports the task's failure. Use a separate latch when a completion milestone has meaning of its own, such as waiting for workers to finish initializing before they begin processing a stream. In `ReportInputs`, the latch is the completion mechanism; the result slots carry the outcomes.

### Not an Ownership Lock

A one-permit semaphore can provide exclusive admission if callers follow the acquire-and-release protocol. It is still not an ownership lock: any thread may call `release()`, including one that never acquired a permit. Use `ReentrantLock` when the thread entering a critical section must also be the one that unlocks it. Also note that a thread that acquires a one-permit semaphore and tries to acquire it again can block on its own permit; the semaphore doesn't recognize that thread as an existing owner.

### Not a Dynamic Roster

If the pricing job starts with three partitions and assigns new partitions between rounds, a `CyclicBarrier` does not let those parties register or leave. Its constructor fixes the arrival count. `Phaser` lets callers define when to register and when to arrive and deregister. That flexibility still needs a policy: a registered party that disappears without arriving or deregistering can leave the others waiting.

**Key points**
- Use task results directly when you don't need a separate completion milestone.
- Use a lock for ownership and a semaphore for permits.
- Use `CyclicBarrier` for a fixed party count and `Phaser` when membership must change.

## Putting It All Together

For the pricing backend, give each synchronizer a lifetime that matches its condition. Create a new latch for each report load. Share the query gate across reports on the same instance. Give each pricing run its own barrier and reuse it only for that run's rounds.

```mermaid
flowchart TD
    REPORT["Report coordinator"] -->|Submit input loads| WORK["Input workers"]
    WORK -->|Use for query and cleanup| GATE["Shared query gate"]
    WORK -->|Record a value or caught exception| OUT["Result slots"]
    WORK -->|Signal in finally| LATCH["Per-report latch"]
    REPORT -->|Timed await| LATCH
    REPORT -->|Read after await returns true| OUT
    REPORT -->|All inputs succeeded| ROUNDS["Pricing rounds"]
    REPORT -->|Submission, input, or wait fails| STOP["Abort report"]
    ROUNDS -->|All rounds succeeded| PUBLISH["Publish report"]
    ROUNDS -->|Round failed| STOP
```

1. The **Report coordinator** submits independent input loads. Each worker uses the **Shared query gate** before issuing a database call, so concurrent reports compete for the same per-instance capacity.
2. The gate returns the permit, if acquired, when the protected call exits. The worker records its value or caught exception in a **Result slot**, then signals the **Per-report latch** in `finally`, even if it could not write an outcome.
3. The coordinator reads the **Result slots** only after its timed wait returns `true`. It starts **Pricing rounds** only if every input succeeded. A failed submission, failed or missing outcome, timeout, or interruption aborts the report.
4. **Pricing rounds** uses its own barrier to separate the calculation rounds. The coordinator publishes only after all rounds succeed.

The report coordinator should not occupy a worker thread that its input tasks need. And those input tasks should return their query permits before entering any group wait. Holding a scarce permit while waiting for a peer that needs the same permit creates a dependency that a larger timeout only prolongs.

Test the failure paths as deliberately as the happy path. Arrange for a loader to throw and verify that the coordinator reports the failure rather than a latch timeout. Interrupt a caller waiting for a permit and verify that the configured limit still holds. Let a barrier party miss its deadline and verify that the rest of the group exits without publishing. Use explicit signals to put threads in the state you want to test; a sleep is not proof a worker got there.

The design is ready when you can answer three questions for every wait: what lets it finish, what happens if that never occurs, and who is responsible for cleanup? Those answers matter more than how many lines the synchronization code takes.

**Key points**
- Match lifetime to condition: per operation for completion, shared for capacity, per group for rounds.
- Don't hold a scarce permit while waiting for a peer that needs it.
- Test timeouts, interruption, and partial failure without guessing thread timing.
