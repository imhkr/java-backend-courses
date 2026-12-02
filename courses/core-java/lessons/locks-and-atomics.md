# Locks and Atomics

On Monday, your Java service starts accepting invoice exports. It runs one instance and promises each account no more than three active exports. In testing, requests arrive one at a time. The service checks the account’s active count, sees room, and adds the new export.

On Tuesday, two requests arrive when the account already has two active exports. Both read `2` before either records its export. Both accept. The account now has four active exports, even though each request followed the rule as written.

You try an `AtomicInteger`, a Java counter whose individual updates cannot be split by another thread. The counter now records all four exports accurately. It still does not enforce the limit: reading the count and incrementing it are two separate operations.

The fix depends on what must change together. If admission changes only a count, make the check and increment one conditional update. If admission must also record the export ID, use a lock so only one thread at a time can make that whole decision. Keep the export itself outside the lock.

**An exclusive lock gives one thread at a time access to a protected operation, while atomics let threads read or update one value indivisibly without acquiring an explicit lock.**

## Start With the Rule

An *invariant* is a rule that every completed operation must preserve. The invoice service has two: an account has at most three active exports, and an export ID appears at most once among those active exports. Saying “the counter is thread-safe” tells you nothing about whether either rule holds.

A *critical section* is the part of the operation that must run without another thread touching the same protected state. For the invoice service, it starts when you inspect the active IDs and ends when you record the admission decision. Rendering the invoice, calling object storage, and sending a response are not part of that decision.

```mermaid
flowchart TD
    A["Admission rule"] --> B{"What must change together?"}
    B -->|Only the count| C["Conditional atomic update"]
    B -->|Limit and export IDs| D["One locked operation"]
    C -->|Accepted| E["Run export after admission"]
    D -->|Accepted| E
    C -->|Rejected| F["Return rejection without running export"]
    D -->|Rejected| F
```
1. **Admission rule** names the promise you need to keep, not the Java type you plan to use.
2. **What must change together?** asks what one request has to inspect and update before another request can make its decision.
3. **Conditional atomic update** works when the decision depends only on the count. It commits a new count only if the count still equals the one used to make the decision.
4. **One locked operation** works when the decision depends on both the limit and the export IDs. Every operation that reads or changes those IDs uses the same lock.
5. **Run export after admission** keeps the slow work out of the decision. An accepted export still occupies a slot until completion even though it no longer holds the lock.

The tempting fix is to replace an `int` with an `AtomicInteger` and leave the rest of the method alone. Here, each instance represents one account:

```java
package com.example.exports;

import java.util.concurrent.atomic.AtomicInteger;

public final class SplitExportSlots {

    private final AtomicInteger active = new AtomicInteger();

    public boolean tryAcquire() {
        if (active.get() >= 3) {
            return false;
        }
        active.incrementAndGet(); // The check above is a separate operation.
        return true;
    }
}
```

Start at `2`. Request A reads `2` and passes the check. Request B also reads `2` and passes. A increments the count to `3`; B increments it to `4`. Neither increment was lost. The fault is that the method commits a decision based on an observation that may no longer be true.

This is a *race condition*: correctness depends on the relative timing of operations. It is not a visibility problem. Both reads can see the right value at the moment they execute and still lead to a wrong result. Adding more guarantees to the read cannot make the later increment conditional.

Before you pick a primitive, draw a boundary around the state the rule covers. A lock is often the easiest implementation to review when the rule spans several pieces of state. If the state really is one number and the next value is cheap to compute, an atomic update can express the rule without a separate waiting and ownership protocol.

**Key points**
- Name the invariant before choosing a concurrency primitive.
- An atomic read followed by an atomic write is not an atomic decision.
- Protect admission and completion bookkeeping, not the export itself.

## Write the Admission Operation

`ReentrantLock` implements `Lock`, an interface for explicit lock acquisition and release. *Reentrant* means a thread that already owns the lock can acquire it again; each successful acquisition needs a matching release. Unlike a `synchronized` block, an explicit lock does not release itself when execution leaves a block. Put `unlock()` in `finally`.

This gate stores the active IDs in a `HashSet`. Because the set’s size is the count, there is no second field to keep in sync. Each instance protects one account, and the set never escapes the class.

```java
package com.example.exports;

import java.util.HashSet;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.locks.ReentrantLock;

public final class ExportGate {

    public enum Admission { ACCEPTED, ALREADY_ACTIVE, AT_LIMIT }

    private final ReentrantLock lock = new ReentrantLock();
    private final Set<String> activeIds = new HashSet<>();

    public Admission tryStart(String exportId) {
        Objects.requireNonNull(exportId, "exportId");
        lock.lock();
        try {
            if (activeIds.contains(exportId)) {
                return Admission.ALREADY_ACTIVE;
            }
            if (activeIds.size() >= 3) {
                return Admission.AT_LIMIT;
            }
            activeIds.add(exportId); // Record admission before releasing the lock.
            return Admission.ACCEPTED;
        } finally {
            lock.unlock();
        }
    }

    public void finish(String exportId) {
        Objects.requireNonNull(exportId, "exportId");
        lock.lock();
        try {
            if (!activeIds.remove(exportId)) {
                throw new IllegalStateException("Export is not active: " + exportId);
            }
        } finally {
            lock.unlock();
        }
    }
}
```

```mermaid
flowchart TD
    A["Acquire gate lock"] --> B{"ID already active?"}
    B -->|Yes| C["ALREADY_ACTIVE"]
    B -->|No| D{"Three IDs active?"}
    D -->|Yes| E["AT_LIMIT"]
    D -->|No| F["Record ID and select ACCEPTED"]
    C --> G["Release gate lock and return"]
    E --> G
    F --> G
```
1. **Acquire gate lock** gives the request exclusive access to the set. Even though the method is named `tryStart`, it can wait for the lock; it does not wait for export capacity.
2. **ID already active?** checks membership first. On **Yes**, **ALREADY_ACTIVE** tells the caller not to launch a duplicate, even when the account is also full.
3. On **No**, **Three IDs active?** checks capacity against the same protected set. On **Yes**, **AT_LIMIT** leaves the set unchanged.
4. On **No**, **Record ID and select ACCEPTED** inserts the ID while the checking thread still owns the lock. Competing requests cannot take the same slot.
5. **Release gate lock and return** runs on all three paths. Java executes `finally` before the selected result reaches the caller; it also releases the lock if the protected code throws.

If the caller already owns the export lifecycle and only needs to reserve a numeric slot, use *compare-and-set*, or CAS. CAS takes an expected value and a proposed replacement. It commits the replacement only if the current value equals the expected value at that instant, and reports whether it succeeded.

```java
package com.example.exports;

import java.util.concurrent.atomic.AtomicInteger;

public final class AtomicExportSlots {

    private final AtomicInteger active = new AtomicInteger();

    public boolean tryAcquire() {
        while (true) {
            int current = active.get();
            if (current >= 3) {
                return false;
            }
            if (active.compareAndSet(current, current + 1)) { // Recheck at commit.
                return true;
            }
        }
    }

    public void release() {
        while (true) {
            int current = active.get();
            if (current == 0) {
                throw new IllegalStateException("No active export to release");
            }
            if (active.compareAndSet(current, current - 1)) {
                return;
            }
        }
    }
}
```

If A and B both read `2`, at most one CAS from `2` to `3` succeeds before the value changes again. The loser rereads. If the count is still `3`, it returns `false`; if a completion has freed a slot, it can try again. The successful CAS is the *linearization point*: the instant at which the successful reservation takes effect. A rejection takes effect at the read that observed a full count. It does not promise the account will still be full by the time the caller receives the result.

The count-only version cannot tell which export owns a slot. A double release can succeed if another export is still active. The check against zero detects an empty counter, not a bad caller. Pair exactly one release with each successful acquisition in either design. The ID-based gate checks which IDs are active. If it must reject stale completions after an ID is reused, give each admission a distinct token and check that token before removing the reservation.

**Key points**
- Use one `ReentrantLock` to guard every access to the same mutable state.
- Put `unlock()` in `finally`, after successful lock acquisition.
- Retry a failed CAS using a fresh observation; do not keep retrying the stale expected value.
- A numeric reservation is not an export identity.

## Under the Hood

When an `ExportGate` is constructed, its `ReentrantLock` constructs an internal synchronizer. The default constructor selects `ReentrantLock.NonfairSync`, which extends `ReentrantLock.Sync`; `Sync` extends `AbstractQueuedSynchronizer` (AQS). AQS supplies a `volatile int` called `state` and the machinery for a queue of waiting threads. For this lock, `state` is the hold count: zero means free, one means held once, and higher values represent reentrant acquisitions. A separate owner reference identifies the thread allowed to release the lock.

Construction does not create a worker or a queue node for every possible caller. The fast path uses the AQS `state` field in the synchronizer instance. Queue nodes are needed only if calls reach the waiting path.

```mermaid
sequenceDiagram
    participant A as Request A
    participant L as Lock and AQS
    participant S as Active IDs
    participant B as Request B
    A->>L: lock()
    L-->>A: lock() returns after acquisition
    A->>S: Check and add ID
    B->>L: lock()
    Note over L: B enqueues and parks inside lock()
    A->>L: unlock()
    L-)B: unpark(B)
    Note over L: B retries and acquires inside the original lock() call
    L-->>B: lock() returns after acquisition
    B->>S: Check updated IDs
    B->>L: unlock()
```
1. **Request A** calls `lock()` on **Lock and AQS**. On the uncontended path, the synchronizer changes `state` from zero to one with CAS and records A as owner. The `void` method then returns.
2. **Request A** accesses **Active IDs**. The membership check, size check, and insertion run on A’s own thread, not on a lock worker.
3. **Request B** calls `lock()` on **Lock and AQS** while A owns it. In this trace, B cannot acquire, so AQS enqueues it and parks it after rechecking. B’s `lock()` call is still pending.
4. **Request A** calls `unlock()` on **Lock and AQS**. Its final release clears ownership and publishes a zero state. In this trace, B is the waiting successor, so the release path unparks it, making it eligible to run.
5. **Request B** retries inside its original `lock()` call. The wake-up did not grant ownership. Here B succeeds and `lock()` returns, but a competing caller can beat it to a nonfair lock.
6. **Request B** checks **Active IDs** after acquiring, so it sees A’s insertion. B then calls `unlock()` on **Lock and AQS**, whether it admits an export or rejects one.

The queue is an internal linked structure for coordinating waiters, not a strict arrival-order contract. In the contended path, `AbstractQueuedSynchronizer.acquire(int)` arranges retries and waiting. `LockSupport.park()` can return without a matching `unpark()`, so the acquisition path checks whether it can proceed rather than treating a return from `park()` as permission. `LockSupport.unpark(Thread)` can also arrive before the target parks: its single permit lets that upcoming park return immediately.

On the release side, `ReentrantLock.unlock()` calls `AbstractQueuedSynchronizer.release(int)`. If the owner had acquired the lock twice, the first release just reduces the hold count and leaves the owner in place. Only the release that takes the count to zero makes the lock available and can signal a waiter.

The visibility guarantee is part of the `Lock` contract. A full release *happens-before* a subsequent successful acquisition of the same lock by another thread. That handoff makes the previous owner’s protected writes visible to the new owner. `HashSet` does not need its own concurrency mechanism here because neither thread touches it outside that contract. An unlocked `size()` added for convenience would break the discipline, even if every modification still took the lock.

The atomic version has a different path. Each `AtomicInteger` holds its own `volatile` integer value. `get()` reads that value with volatile-read semantics. `compareAndSet()` is a conditional read-modify-write operation with the memory effects specified by `VarHandle.compareAndSet`: a volatile read, and a volatile write if the replacement succeeds. Nothing is enqueued on the `AtomicInteger`; after a failed comparison, the application’s `while` loop decides to try again.

HotSpot can compile CAS to hardware atomic operations. The exact instructions depend on the processor and JVM compilation path; the Java contract does not require a particular instruction. On a multicore machine, cores coordinate ownership of the memory containing the counter when they update it. Under heavy contention, unsuccessful attempts and repeated reads still take CPU time. The absence of a lock queue does not make the counter free to update.

What if the count goes `2 → 3 → 2` between a read and a CAS? This is called *ABA*: the value matches again, although something happened in between. It is harmless here because the rule needs only the current count. It would not be harmless if `2` meant “the same two exports are still running.” When intervening changes matter, compare a state that carries the required information, such as an immutable snapshot with a version, rather than treating numeric equality as proof that nothing changed.

### See It Yourself

The following probe holds a lock on the main thread and starts a named platform thread, a Java thread backed by an operating-system thread. It waits until the lock reports that the contender is queued, then prints its process ID and gives you a window to inspect it.

```java
package com.example.exports;

import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.LockSupport;
import java.util.concurrent.locks.ReentrantLock;

public final class LockProbe {

    public static void main(String[] args) throws InterruptedException {
        var lock = new ReentrantLock();
        var contender = Thread.ofPlatform().name("export-contender").unstarted(() -> {
            lock.lock();
            try {
                System.out.println("Contender acquired the lock");
            } finally {
                lock.unlock();
            }
        });

        lock.lock();
        try {
            contender.start();
            long start = System.nanoTime();
            while (!lock.hasQueuedThread(contender)) {
                if (System.nanoTime() - start >= TimeUnit.SECONDS.toNanos(5)) {
                    throw new IllegalStateException("Contender did not queue");
                }
                LockSupport.parkNanos(TimeUnit.MILLISECONDS.toNanos(1));
            }
            System.out.printf("Run jcmd %d Thread.print -l%n",
                    ProcessHandle.current().pid());
            Thread.sleep(30_000); // Keep the owner in place for inspection.
        } finally {
            lock.unlock();
        }
        contender.join();
    }
}
```

Save the block as `com/example/exports/LockProbe.java` and, from the directory that contains `com`, run `java com/example/exports/LockProbe.java` with JDK 25. The source launcher requires the file's path to match its package declaration. Run the printed `jcmd` command from a second terminal on the same machine as the same user. Look for `export-contender` waiting in a parking stack that includes `LockSupport` and `AbstractQueuedSynchronizer`, rather than looking for a thread in the `BLOCKED` state used for entry into a `synchronized` monitor. With `-l`, inspect the synchronizer held by the main thread. A thread dump is a snapshot: take it before the pause ends. In a debugger, you can also put a breakpoint on the successful `compareAndSet` branch in `AtomicExportSlots` and inspect the observed and proposed counts.

**Key points**
- `ReentrantLock` uses an AQS hold count, owner reference, and a queue created as needed.
- Unparking a thread lets it retry; it does not hand that thread the lock.
- Release and subsequent acquisition of the same lock provide visibility for protected writes.
- CAS has no lock wait queue; failed attempts can still consume CPU.

## Put a Budget on Waiting

A per-account lock keeps unrelated accounts from waiting on each other, provided all requests for an account use the same gate instance. It does not make a busy account cheap. If a caller holds the lock across a storage upload, every request that needs that gate queues behind the upload. A stalled upload can delay even requests that should immediately return `ALREADY_ACTIVE` or `AT_LIMIT`.

The wrong critical section includes the export itself. The method accepts a `Runnable`, a unit of work supplied by its caller, and executes it while holding the gate:

```java
package com.example.exports;

import java.util.concurrent.locks.ReentrantLock;

public final class ExportHeldUnderLock {

    private final ReentrantLock lock = new ReentrantLock();

    public void runExport(Runnable renderAndUpload) {
        lock.lock();
        try {
            renderAndUpload.run(); // Slow I/O holds up every caller of this gate.
        } finally {
            lock.unlock();
        }
    }
}
```

Moving the work out of the critical section removes that dependency. A busy gate can still have a long queue, so you may want to give lock acquisition a wait budget. `tryLock(long, TimeUnit)` returns `true` on acquisition and `false` on timeout. It throws `InterruptedException` if the thread is already interrupted on entry or is interrupted while acquiring, clearing the interrupt status when it throws. The budget controls waiting, not the protected work, and is not a hard wall-clock deadline for acquisition or return.

Here is an alternative gate for an endpoint that wants to distinguish a full account from contention on its admission lock:

```java
package com.example.exports;

import java.util.HashSet;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;

public final class TimedExportGate {

    public enum Admission { ACCEPTED, ALREADY_ACTIVE, AT_LIMIT, LOCK_BUSY }

    private final ReentrantLock lock = new ReentrantLock();
    private final Set<String> activeIds = new HashSet<>();

    public Admission tryStart(String exportId) throws InterruptedException {
        Objects.requireNonNull(exportId, "exportId");
        if (!lock.tryLock(20, TimeUnit.MILLISECONDS)) {
            return Admission.LOCK_BUSY; // No ownership, so do not unlock.
        }
        try {
            if (activeIds.contains(exportId)) {
                return Admission.ALREADY_ACTIVE;
            }
            if (activeIds.size() >= 3) {
                return Admission.AT_LIMIT;
            }
            activeIds.add(exportId);
            return Admission.ACCEPTED;
        } finally {
            lock.unlock();
        }
    }

    public void finish(String exportId) {
        Objects.requireNonNull(exportId, "exportId");
        lock.lock();
        try {
            if (!activeIds.remove(exportId)) {
                throw new IllegalStateException("Export is not active: " + exportId);
            }
        } finally {
            lock.unlock();
        }
    }
}
```

```mermaid
flowchart TD
    A["Timed acquisition"] -->|Acquired| B["Decide admission and unlock"]
    A -->|Timed out| C["LOCK_BUSY"]
    A -->|Interrupted| D["Propagate interruption"]
    B -->|Accepted| E["Run and finish export"]
    B -->|Rejected| F["Return admission result"]
```
1. **Timed acquisition** tries to own the gate for the admission decision. The example budgets 20 milliseconds for acquisition; that number illustrates a policy, not a recommendation for every endpoint.
2. On **Acquired**, **Decide admission and unlock** checks the set, records an accepted ID, and releases the lock on all paths.
3. On **Timed out**, **LOCK_BUSY** tells the caller no decision was made about the account’s capacity. Retrying immediately in a tight loop would defeat the wait budget.
4. On **Interrupted**, **Propagate interruption** lets the caller handle its cancellation policy. This method does not translate cancellation into an ordinary capacity rejection.
5. On **Accepted**, **Run and finish export** runs the work without the lock, then separately reacquires it to remove the ID.
6. On **Rejected**, **Return admission result** preserves the distinction between a duplicate ID and a full account. No export is started, and nothing needs to be released.

Cleanup has a different contract from admission. Admission may decline to take the lock because no slot has yet been reserved. Completion cannot simply give up on a timeout: that would leave a slot permanently occupied. This example uses a short, noninterruptible critical section for completion. If completion stalls, investigate where the lock is held; do not mask that failure by skipping cleanup.

The default `ReentrantLock` is nonfair: a new caller may acquire it ahead of an existing waiter. `new ReentrantLock(true)` favors longer-waiting threads under contention. Favoring waiters can reduce variation in lock wait times, but handing off to an older waiter can cost throughput when that thread is not currently running. Fairness does not control CPU scheduling, and untimed `tryLock()` can bypass the fairness policy. Change the policy only for a specific access-order problem you can observe.

For locks, measure acquisition time separately from hold time. Long holds point to work you should move; short holds plus long waits point to contention. Count `LOCK_BUSY` separately from `AT_LIMIT` so the two problems are distinguishable. For an atomic loop, watch CPU consumption alongside completed operations; lower lock wait time is not a win if a hot counter burns the cores doing retries.

**Key points**
- Keep I/O, callbacks, and long computations outside the critical section.
- A timed lock acquisition distinguishes contention from a business-rule rejection.
- Completion must release the reservation even when admission uses a wait budget.
- Measure waiting, hold time, and CAS retry costs before changing primitives or fairness.

## What Locks and Atomics Are NOT

### A Lock Is Not a Cross-Process Agreement

An `ExportGate` coordinates threads using the same object. Two service replicas have different heaps, and two `new ExportGate()` calls in one replica also produce distinct locks and sets. Either mistake allows separate admission decisions for the same account. In-process locking is appropriate only when the process owns the rule. A service-wide limit needs a shared authority, such as a database transaction that makes the conditional reservation and records the export together.

### An Atomic Counter Is Not an Identity Registry

An accurate count is not proof that the expected exports are running. Releasing someone else’s slot can keep the counter within bounds while admitting work that should have been rejected. Two atomic fields do not fix this: readers can observe a state between updates to the first and second field. An `AtomicReference` can instead replace a single immutable snapshot that contains both fields, but competing callers may repeatedly build snapshots that never get installed. Prefer the lock if copying the state costs more than the short protected operation.

### A Nonblocking Atomic Update Is Not a Per-Caller Deadline

A CAS attempt does not park waiting for another caller to release a lock. A CAS loop, however, can lose repeatedly to other callers. That is not a guarantee that any particular caller finishes within a bounded number of attempts. Keep retry computations cheap and free of side effects. If you put an upload in the retry body, a failed CAS cannot undo the upload, and the next attempt can repeat it.

```mermaid
flowchart TD
    A["Required guarantee"] --> B{"Where is the rule enforced?"}
    B -->|Several replicas| C["Shared authority"]
    B -->|One process| D{"What does the decision need?"}
    D -->|Export identities| E["One protected state"]
    D -->|Count alone| F["CAS with possible retries"]
```
1. **Required guarantee** starts with what must remain true for users, not what a Java object can do.
2. **Where is the rule enforced?** separates deployment scope from thread coordination. With **Several replicas**, **Shared authority** must make the decision across process boundaries.
3. With **One process**, **What does the decision need?** asks what data must remain consistent in the local decision.
4. With **Export identities**, **One protected state** keeps membership and capacity in the same operation, as the locked set does.
5. With **Count alone**, **CAS with possible retries** preserves the numeric rule without guaranteeing when an individual caller wins.

**Key points**
- A local lock protects only callers that share the lock instance.
- Atomic fields do not automatically form one atomic state.
- A CAS loop can retry repeatedly, so keep side effects outside it.

## Putting It All Together

Start with the invoice service’s actual rule: no more than three active exports for an account, and no two active exports with the same ID. Use `ExportGate`, not the count-only primitive. Supply the same gate to every runner for that account. The caller owns the lifecycle: it records admission, runs the export outside the lock, and removes the ID even if rendering or upload throws.

```java
package com.example.exports;

import java.util.Objects;

public final class ExportRunner {

    private final ExportGate gate;

    public ExportRunner(ExportGate gate) {
        this.gate = Objects.requireNonNull(gate, "gate");
    }

    public ExportGate.Admission run(String exportId, Runnable renderAndUpload) {
        Objects.requireNonNull(renderAndUpload, "renderAndUpload");
        ExportGate.Admission admission = gate.tryStart(exportId);
        if (admission != ExportGate.Admission.ACCEPTED) {
            return admission;
        }

        try {
            renderAndUpload.run(); // Admission has already released the lock.
            return admission;
        } finally {
            gate.finish(exportId);
        }
    }
}
```

```mermaid
sequenceDiagram
    participant R as Runner
    participant G as Account gate
    participant W as Export work
    R->>G: tryStart ID
    alt Accepted
        G-->>R: ACCEPTED
        R->>W: Render and upload
        W-->>R: Complete or throw
        R->>G: finish ID in finally
        G-->>R: ID removed
    else Rejected
        G-->>R: Return rejection
    end
```
1. **Runner** asks **Account gate** to start an export with a particular ID. The gate makes the admission decision under its lock.
2. On **Accepted**, **Account gate** records the ID, unlocks, and returns **ACCEPTED** to **Runner**.
3. **Runner** calls **Export work** to render and upload. Other requests can make admission decisions while the work executes; they see the reserved ID.
4. **Export work** can complete or throw. In either case **Runner** calls **Account gate** to finish the ID in `finally`.
5. **Account gate** removes the ID under the same lock and returns. A successful `run` then returns `ACCEPTED`; if the export threw and cleanup succeeded, the original exception continues to the caller.
6. On **Rejected**, **Account gate** returns the reason to **Runner**. No work is started, and `finish` is not called because nothing was reserved.

The `Runnable` here must finish the export before it returns. If it merely submits work to a queue, `finally` runs too early and frees a slot while the export is still pending. In that design, the task that owns completion must release the reservation after the work ends, and the submitter must release it if queue submission fails. A `finally` block can handle a Java exception, not a process crash; durable reservations need a recovery policy in the system that owns them.

To verify admission under contention, hold two exports open and start several callers together with different IDs. Hold any newly accepted export open until the admission attempts finish so the slot cannot be reused during the check. Exactly one caller should be accepted, and the rest should observe a full account. Separately, make the work throw and verify that a later request can reuse the freed slot. Those checks test the invariant and the lifecycle, not merely whether the code contains a lock.

**Key points**
- Use the locked set when capacity and export identity must agree.
- Use conditional CAS when the rule depends on one current value and nothing else.
- Tie each release to the reservation’s actual end, not to when work is submitted.
- Verify contention and failure cleanup separately.
