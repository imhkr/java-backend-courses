# Deadlocks, Races and Thread Dumps

At 10:04, a Java wallet service reports two successful $80 debits from an account that started with $100. The stored balance is $20. Each request checked that there was enough money, but both checked before either saved its result. The service approved $160 and recorded only one $80 deduction.

The team puts the balance check and deduction inside a lock, which grants one thread at a time access to that work. A single-wallet debit now behaves correctly. But a transfer touches two wallets, so its code takes two locks: first the source wallet, then the destination.

The next incident looks different. A transfer from wallet 101 to wallet 202 holds the lock for 101 and waits for 202. A transfer in the opposite direction holds the lock for 202 and waits for 101. Neither request returns, and neither thread can reach the line that releases its first lock.

The two failures need different evidence. For the debit, you need to know which operations overlapped. For the transfer, a snapshot of thread stacks and lock ownership on the live Java Virtual Machine (JVM) can show exactly why neither thread can move.

**A race is a bug whose outcome depends on timing, a deadlock is a cycle of dependencies that prevents progress, and a thread dump is a JVM snapshot used to inspect what threads are doing or waiting for.**

## Find the Rule That Must Hold

An *invariant* is a rule the program must preserve. For a wallet debit, a successful request must deduct its amount exactly once without leaving the wallet negative. With 10,000 cents available, at most one of two concurrent 8,000-cent requests may succeed. The balance alone is not enough to verify the rule: 2,000 cents is correct after one success and wrong after two.

An *interleaving* is the order in which steps from different threads run. The wrong debit has three steps: read, check, and write. Two threads can each execute those steps in program order and still produce the wrong result when their steps overlap.

```mermaid
flowchart TD
    START["Balance: 10,000 cents"]
    READ["Both requests read 10,000"]
    CHECK["Both pass the 8,000-cent check"]
    WRITE["Both write 2,000"]
    RESULT["Two successes, one deduction"]
    START --> READ --> CHECK --> WRITE --> RESULT
```

1. **Balance: 10,000 cents** is the shared starting value.
2. **Both requests read 10,000** because neither has written a new balance yet.
3. In **Both pass the 8,000-cent check**, each request makes its decision using its own copy of the starting balance.
4. In **Both write 2,000**, the second write replaces the first with the same value. This is a *lost update*: two successful operations leave the effect of one.
5. **Two successes, one deduction** violates the business rule even though the final balance is nonnegative.

A *critical section* is the code that must not overlap with other code accessing the same protected state. Java gives every object an intrinsic lock, also called a *monitor*. `synchronized` acquires that monitor on entry and releases it on exit. For the debit, the smallest useful critical section starts before the balance read and ends after the decision and any deduction. Locking just the assignment leaves the decision unprotected.

A *data race* has a narrower meaning than the business bug: two threads access the same variable, at least one writes, and the accesses are not ordered by *happens-before*, Java's guarantee that one action's effects are visible to another. The examples below use `volatile` to make individual balance reads and writes visible across threads. The volatile accesses are individually atomic and obey volatile ordering rules, but two volatile writes need not be ordered by happens-before. The lost update is a business race because the read-check-write sequence is not atomic. Visibility does not make a sequence of actions indivisible.

Transfers add a second invariant: moving money between wallets must preserve their combined balance. Protecting both wallets long enough to make the move fixes that problem inside one JVM, but creates a new question: can a thread holding one lock wait for another thread that needs the first? A *lock order* answers that question by requiring every operation that needs both locks to acquire them in the same order.

**Key points**
- State the invariant before deciding what to lock.
- Making reads and writes visible does not make a read-check-write sequence atomic.
- If an operation needs multiple locks, define their acquisition order as part of the design.

## Write the Fix, Then Prove It

Use integer cents to keep the example about concurrency. `RacyWallet` splits a debit across a volatile read and a volatile write. The `afterRead` callback is a teaching aid that lets a test pause both callers at the same point. It is not a hook you would put in a real wallet.

```java
package com.example.wallet;

import java.util.Objects;

public final class RacyWallet {
    private volatile long balance;
    private final Runnable afterRead;

    public RacyWallet(long openingBalance, Runnable afterRead) {
        if (openingBalance < 0) {
            throw new IllegalArgumentException("Negative opening balance");
        }
        this.balance = openingBalance;
        this.afterRead = Objects.requireNonNull(afterRead);
    }

    public boolean debit(long cents) {
        if (cents <= 0) {
            throw new IllegalArgumentException("Debit must be positive");
        }
        long before = balance;
        afterRead.run();
        if (before < cents) {
            return false;
        }
        balance = before - cents; // Another caller can write from the same snapshot.
        return true;
    }

    public long balance() {
        return balance;
    }
}
```

The corrected wallet uses one private monitor for all balance access. It also supports transfers between wallets. The example assumes the service has one live wallet object per account and that account IDs are stable and unique. A transfer between distinct objects with the same ID is rejected rather than letting an ambiguous order into the locking code.

```java
package com.example.wallet;

import java.util.Objects;

public final class OrderedWallet {
    private final long accountId;
    private final Object monitor = new Object();
    private long balance;

    public OrderedWallet(long accountId, long openingBalance) {
        if (openingBalance < 0) {
            throw new IllegalArgumentException("Negative opening balance");
        }
        this.accountId = accountId;
        this.balance = openingBalance;
    }

    public boolean debit(long cents) {
        requirePositive(cents);
        synchronized (monitor) { // Read, check, and write share one monitor.
            if (balance < cents) {
                return false;
            }
            balance -= cents;
            return true;
        }
    }

    public long balance() {
        synchronized (monitor) {
            return balance;
        }
    }

    public static boolean transfer(OrderedWallet source, OrderedWallet target, long cents) {
        Objects.requireNonNull(source);
        Objects.requireNonNull(target);
        requirePositive(cents);
        if (source.accountId == target.accountId) {
            throw new IllegalArgumentException("Transfer requires distinct account IDs");
        }

        boolean sourceFirst = source.accountId < target.accountId;
        OrderedWallet first = sourceFirst ? source : target;
        OrderedWallet second = sourceFirst ? target : source;

        synchronized (first.monitor) {
            synchronized (second.monitor) { // Always acquire the higher ID second.
                if (source.balance < cents) {
                    return false;
                }
                long credited = Math.addExact(target.balance, cents);
                source.balance -= cents;
                target.balance = credited;
                return true;
            }
        }
    }

    private static void requirePositive(long cents) {
        if (cents <= 0) {
            throw new IllegalArgumentException("Amount must be positive");
        }
    }
}
```

The transfer computes the destination balance before changing either wallet. `Math.addExact` throws on overflow, so an unrepresentable credit does not leave a debit applied by itself. The monitor protects the update from other threads; it does not undo changes when code throws. Notice also that two separate calls to `balance()` are not a snapshot of both wallets. A reader that needs such a snapshot must acquire both monitors in the same order as a transfer.

```mermaid
flowchart TD
    OUT["Transfer 101 to 202"]
    BACK["Transfer 202 to 101"]
    FIRST["Acquire monitor 101"]
    SECOND["Acquire monitor 202"]
    MOVE["Check and move cents"]
    RELEASE["Release 202 then 101"]
    OUT --> FIRST
    BACK --> FIRST
    FIRST --> SECOND --> MOVE --> RELEASE
```

1. **Transfer 101 to 202** names wallet 101 as the source.
2. **Transfer 202 to 101** names wallet 202 as the source but does not reverse the lock order.
3. Both paths go to **Acquire monitor 101** first. If one transfer already holds it, the other waits without owning 202.
4. The owner proceeds to **Acquire monitor 202** while still holding 101. It can wait for a debit on 202, but a debit does not ask for 101.
5. In **Check and move cents**, the transfer checks the source and, if funded, calculates the credit and updates both balances.
6. **Release 202 then 101** follows from exiting the nested blocks. The locks are released on rejection or exception as well as on success.

To prove the bad outcome, make both requests reach the vulnerable point before either can pass it. A `CyclicBarrier` is a rendezvous: each caller waits there until the configured number of callers arrives. The test places it after the vulnerable read. For the fixed wallet, the barrier belongs *outside* `debit`. Placing it inside the monitor would make the first caller wait for a second caller that cannot enter.

```java
package com.example.wallet;

import java.util.concurrent.BrokenBarrierException;
import java.util.concurrent.Callable;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

public final class WalletRaceCheck {
    public static void main(String[] args) throws Exception {
        CyclicBarrier afterBothReads = new CyclicBarrier(2);
        RacyWallet racy = new RacyWallet(10_000, () -> await(afterBothReads));
        int racySuccesses = runTwice(() -> racy.debit(8_000));
        if (racySuccesses != 2 || racy.balance() != 2_000) {
            throw new AssertionError("Expected two approvals and one recorded debit");
        }

        OrderedWallet ordered = new OrderedWallet(101, 10_000);
        CyclicBarrier beforeBothDebits = new CyclicBarrier(2);
        int orderedSuccesses = runTwice(() -> {
            await(beforeBothDebits);
            return ordered.debit(8_000);
        });
        if (orderedSuccesses != 1 || ordered.balance() != 2_000) {
            throw new AssertionError("Expected exactly one approved debit");
        }
    }

    private static int runTwice(Callable<Boolean> debit) throws Exception {
        ExecutorService workers = Executors.newFixedThreadPool(2);
        try {
            Future<Boolean> first = workers.submit(debit);
            Future<Boolean> second = workers.submit(debit);
            return (first.get(10, TimeUnit.SECONDS) ? 1 : 0)
                    + (second.get(10, TimeUnit.SECONDS) ? 1 : 0);
        } finally {
            workers.shutdownNow();
        }
    }

    private static void await(CyclicBarrier barrier) {
        try {
            barrier.await(5, TimeUnit.SECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new AssertionError("Caller interrupted", interrupted);
        } catch (BrokenBarrierException | TimeoutException failure) {
            throw new AssertionError("Callers did not rendezvous", failure);
        }
    }
}
```

A passing check prints nothing. Both versions end with 2,000 cents, so counting approvals is what makes the assertion useful. This forces one specific failing interleaving; it does not prove the absence of every possible concurrency bug. The argument for `OrderedWallet` assumes safe publication and checks that all post-construction balance accesses use the corresponding wallet's monitor and that every operation taking both monitors follows the same acquisition order.

**Key points**
- Protect the decision and the update, not just the assignment.
- Order locks by stable identity, independent of transfer direction.
- Reproduce the vulnerable interleaving and assert the business result, not just the final balance.

## Under the Hood

For a `synchronized` block, `javac` emits JVM instructions named `monitorenter` and `monitorexit`. These are *bytecode*: instructions the JVM executes or compiles into machine code. `javac` also emits an exception path so that a thread leaving the block by throwing still releases the monitor. The JVM cannot take that path on behalf of a thread that is still waiting to enter an inner block.

There is no JVM-wide registry that sorts wallets or verifies your lock order at startup. The `OrderedWallet` constructor creates an ordinary `Object` for each wallet. At run time, the transfer compares IDs and uses the object references to pick the two monitors. In HotSpot, the JVM implementation used in this lesson, an uncontended acquisition can use a lightweight locking path. When a lock needs more bookkeeping, HotSpot can associate an `ObjectMonitor` with the object to track ownership and contenders. The Java monitor is the guarantee you program against; `ObjectMonitor` is part of HotSpot's implementation of it.

An unlock happens-before a later lock of the same monitor. That is why the second debit reads the balance written by the first without a `volatile` field. A thread waiting to enter a `synchronized` block can appear as `BLOCKED` in a dump. Waiting does not give it ownership of that monitor, and it does not release any other monitor it already owns.

Here is what happens if a developer acquires the source first instead of ordering by ID. This example uses *platform threads*, which are Java threads backed by operating-system threads. Each takes its first lock before trying for the second.

```mermaid
sequenceDiagram
    participant Out as To 202
    participant A as Monitor 101
    participant B as Monitor 202
    participant Back as To 101
    Out->>A: Acquire 101
    A-->>Out: Owns 101
    Back->>B: Acquire 202
    B-->>Back: Owns 202
    Out->>B: Try 202 and block
    Back->>A: Try 101 and block
```

1. **To 202** executes `monitorenter` on **Monitor 101**. The lock is free, so **To 202** owns it and continues.
2. **To 101** executes `monitorenter` on **Monitor 202**. That lock is free too, so **To 101** owns it and continues.
3. **To 202** tries **Monitor 202**. It blocks because **To 101** owns 202, and it retains 101 because it has not exited its outer block.
4. **To 101** tries **Monitor 101**. It blocks because **To 202** owns 101, and it retains 202. Neither thread can reach a `monitorexit` for its first lock.

A *wait-for graph* records these dependencies: a thread waiting for a lock points to the thread that owns it. Here `To 202` points to `To 101`, and `To 101` points back. A cycle in this graph is stronger evidence than seeing two threads blocked: it shows why neither owner can release the lock that the other needs. The JVM can report a detectable cycle, but it does not choose a victim and unwind application code to resolve it.

### See It Yourself

Run this next example only in a separate local JVM that you can stop. It makes the wrong order reproducible by letting each thread acquire its source monitor before either can request its destination monitor. The barrier is used to arrange the interleaving; it is not what the threads are waiting on after the cycle forms.

```java
package com.example.wallet;

import java.util.concurrent.BrokenBarrierException;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

public final class DeadlockDemo {
    public static void main(String[] args) throws InterruptedException {
        Object monitor101 = new Object();
        Object monitor202 = new Object();
        CyclicBarrier bothOwnSource = new CyclicBarrier(2);

        Thread to202 = Thread.ofPlatform().name("to-202").unstarted(
                () -> move(monitor101, monitor202, bothOwnSource));
        Thread to101 = Thread.ofPlatform().name("to-101").unstarted(
                () -> move(monitor202, monitor101, bothOwnSource));

        System.out.println("PID: " + ProcessHandle.current().pid());
        to202.start();
        to101.start();
        to202.join();
        to101.join();
    }

    private static void move(Object source, Object target, CyclicBarrier bothOwnSource) {
        synchronized (source) { // Wrong: transfer direction decides lock order.
            try {
                bothOwnSource.await(10, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return;
            } catch (BrokenBarrierException | TimeoutException failure) {
                throw new IllegalStateException("Could not arrange the lock cycle", failure);
            }
            synchronized (target) {
                System.out.println("Both monitors acquired");
            }
        }
    }
}
```

Save the four classes under `src/com/example/wallet/`, each in a file matching its class name. Compile them and disassemble the fixed wallet. `javap -c` shows bytecode; `-p` also includes private members. Compare the `monitorenter` instructions with the lock nesting in `transfer`.

```bash
javac -d out src/com/example/wallet/*.java
java -cp out com.example.wallet.WalletRaceCheck
javap -c -p -classpath out com.example.wallet.OrderedWallet
java -cp out com.example.wallet.DeadlockDemo
```

In another terminal on the same machine, use the printed process ID, or *PID*. Replace `12345` with that value. `jcmd` is a JDK tool that sends a diagnostic command to a live JVM. Run it under the account that owns the Java process, with permission to attach to that process.

```bash
pid=12345
jcmd "$pid" Thread.print -l > wallet-threads.txt
```

In the classic dump, find `to-202` and `to-101`. For each, start at the stack frame in `DeadlockDemo.move`, then read the `waiting to lock` and `locked` entries. Match the monitor identity shown in angle brackets within that dump: the identity `to-202` wants is the one `to-101` holds, and vice versa. HotSpot can also summarize the detected Java-level deadlock. The main thread waiting in `join()` is a consequence, not a member of the two-monitor cycle. Stop the demo with `Ctrl+C` in the terminal where it runs.

**Key points**
- `monitorenter` can block while the thread still owns an outer monitor.
- An unlock publishes prior changes to a later acquirer of the same monitor.
- Match lock ownership and wait edges in the dump; do not diagnose from thread state alone.

## Diagnose Under Production Load

Most slow services do not have a monitor deadlock. *Contention* means several threads want the same resource. A hot wallet can serialize many otherwise correct requests behind its monitor. If the owner calls a remote service before releasing it, network delay becomes lock hold time. Throughput falls and latency rises even though requests still complete. Keep database calls, network calls, and callbacks you do not control outside the lock. If a remote action must be coordinated with the state change, redesign the workflow rather than treating a local lock as a remote transaction.

A thread dump shows a moment, not elapsed time. Take a few samples several seconds apart and compare stacks with request completions. *Starvation* means a particular thread or group repeatedly fails to obtain a resource while others progress. *Livelock* means threads keep taking steps but do not complete useful work, as when both repeatedly release and immediately retry colliding acquisitions. Neither requires a stable monitor cycle.

```mermaid
flowchart TD
    SLOW["Requests stop completing"]
    CAPTURE["Capture stacks and request rates"]
    CYCLE{"Closed wait cycle?"}
    DEAD["Trace owners to the cycle"]
    REPEAT["Compare samples and dependencies"]
    OTHER["Test contention or external waits"]
    SLOW --> CAPTURE --> CYCLE
    CYCLE -->|Yes| DEAD
    CYCLE -->|Not shown| REPEAT --> OTHER
```

1. **Requests stop completing** is the symptom. Identify the affected operations and JVM before collecting evidence.
2. **Capture stacks and request rates** pairs what the threads are doing with whether work is still getting through.
3. **Closed wait cycle?** asks whether the observed dependencies return to their starting point, not merely whether a thread is slow.
4. On **Yes**, **Trace owners to the cycle** means identifying the code that holds each resource while asking for the next.
5. On **Not shown**, **Compare samples and dependencies** to see which owners change and which stacks stay put. Absence of a reported cycle does not rule out dependencies the JVM cannot see.
6. **Test contention or external waits** means checking the resource named by the evidence, such as one busy wallet, a saturated executor, or a database connection that has not returned.

On the affected host or inside the affected container, capture a short series instead of repeatedly dumping every thread indefinitely. In a container, the PID must be the one visible where `jcmd` runs. Large dumps take time and disk space, and stack traces expose internal code names; store them accordingly.

```bash
pid=12345
for sample in 1 2 3; do
  jcmd "$pid" Thread.print -l > "wallet-threads-${sample}.txt"
  if [ "$sample" -lt 3 ]; then sleep 5; fi
done
```

`BLOCKED` means waiting to enter a Java monitor, not any kind of delay. `WAITING` and `TIMED_WAITING` can be normal for workers parked while idle or waiting on a queue. `RUNNABLE` does not prove a thread is using CPU; the Java state can also cover a wait in native code. Use the stack and the resource owner to explain the state. The `-l` option also prints information about owned *ownable synchronizers*, the kind of ownership-tracking synchronizer used by locks such as `ReentrantLock`.

A *virtual thread* is scheduled by the JVM onto platform threads. For an application using virtual threads, collect the thread-per-task view with `Thread.dump_to_file`. Use a destination that the target JVM can write. This format shows virtual-thread stacks and, since JDK 25, lock information such as owned monitors. It does not run the Java-level deadlock detection that the classic `Thread.print` dump reports, so it does not replace that dump.

```bash
pid=12345
jcmd "$pid" Thread.dump_to_file -format=json /tmp/wallet-thread-stacks.json
```

When threads are stuck in database calls, use database evidence. A Java stack can tell you a worker is waiting for a PostgreSQL response, but not which database session holds the conflicting row lock. PostgreSQL's `pg_blocking_pids` reports blocking session IDs. For a wallet service with multiple replicas, row locks and a database transaction can protect the shared invariant across JVMs; per-object monitors cannot.

```sql
SELECT pid AS waiting_pid,
       pg_blocking_pids(pid) AS blocking_pids,
       wait_event
FROM pg_stat_activity
WHERE wait_event_type = 'Lock';
```

**Key points**
- Take several dumps and compare them with request completion rates.
- Choose the dump format for the threads and ownership details you need.
- Inspect the system that owns the contested resource; a JVM dump cannot see database lock ownership.

## What Deadlocks, Races and Thread Dumps Are NOT

```mermaid
flowchart TD
    SIGNAL["Observed symptom"]
    WRONG["Wrong balance"]
    STALL["No progress"]
    TIMEOUT["Caller timed out"]
    ORDER["Reconstruct operation order"]
    OWNERS["Trace resource ownership"]
    OUTCOME["Verify work outcome"]
    SIGNAL --> WRONG --> ORDER
    SIGNAL --> STALL --> OWNERS
    SIGNAL --> TIMEOUT --> OUTCOME
```

1. **Observed symptom** is your starting point, not your diagnosis. A single incident may produce all three symptoms.
2. **Wrong balance** leads to **Reconstruct operation order**: check what each request read, approved, and wrote. A snapshot after both finish cannot supply that history.
3. **No progress** leads to **Trace resource ownership**: follow holders and waiters to find a cycle, a slow owner, or an external dependency.
4. **Caller timed out** leads to **Verify work outcome**: determine whether the operation stopped, kept waiting, or succeeded after the caller left.

### A Race Is Not Necessarily a Data Race

`volatile` gives visibility and ordering for the field's individual reads and writes. It cannot make “read 10,000, approve 8,000, write 2,000” one operation. For one independent value, an atomic conditional update can be an alternative to a monitor. That is an update that changes the value only if it still equals the value you checked. Two separate atomic balances do not, on their own, make a transfer atomic across both.

### A Hang Is Not Necessarily a Monitor Deadlock

A worker can submit a task to its own executor and wait for it. If every worker does this and the executor has no free workers, queued tasks never start. The dependency is between workers, completions, and executor capacity, so a monitor deadlock report may be empty. Check task submission and queue state alongside the stacks. Adding workers can postpone the failure without removing the dependency.

### A Timeout Is Not a Rollback

A client deadline bounds how long the caller waits for an answer. It does not prove that the server stopped. Interrupting a thread does not make it abandon an attempt to enter a `synchronized` block. A timed acquisition with `ReentrantLock.tryLock` can bound the wait for that lock, but your code still has to release any earlier locks and avoid leaving partial updates. For retries of money movement, reuse a stable request ID, enforce its uniqueness within the caller or tenant scope, and record the request and balance changes in the same transaction. A retry that finds the recorded request must not apply the debit again.

**Key points**
- Business races can exist even when individual field accesses are safe.
- A blank deadlock report does not rule out a dependency that prevents progress.
- “No response” is not the same as “no state change.”

## Putting It All Together

For the wallet service, start with separate checks for correctness and progress. The debit check counts successes and verifies the stored balance. The transfer design gives all operations a shared rule: acquire distinct wallets in increasing account-ID order. No monitor cycle can follow that rule, because each thread holding one wallet can wait only for a greater ID, and a chain of strictly increasing IDs cannot return to its starting point.

```mermaid
flowchart TD
    RULE["Write the wallet invariant"]
    OWNER["Choose who owns the state"]
    GUARD["Guard the whole change"]
    TEST["Force the failing interleaving"]
    WATCH["Capture evidence under load"]
    RULE --> OWNER --> GUARD --> TEST --> WATCH
```

1. **Write the wallet invariant** in observable terms: 10,000 cents permits one 8,000-cent approval, and a transfer preserves the sum.
2. **Choose who owns the state**: an in-memory wallet can belong to one JVM; a balance shared by replicas must be coordinated where those replicas share state.
3. **Guard the whole change** with one critical section for a debit and a consistent acquisition order for any operation that needs both wallets.
4. **Force the failing interleaving** to show that the original check fails and the fix preserves the expected result. Use a disposable process for a deliberate deadlock.
5. **Capture evidence under load** by pairing thread dumps with completions, queue depth, or database waits. This tells you whether the fix removed the dependency or merely changed how the slowdown appears.

The monitoring and the fixes answer different questions. A dump can show that the transfer threads wait on each other; it cannot recover the timing of two balance reads that happened minutes ago. A coordinated race check can show that two approvals were possible in the original debit; it cannot tell you why production requests are still slow after the fix. Preserve both kinds of evidence and use each for the question it can answer.

**Key points**
- Reason about correctness from the business invariant, and use lock ordering to rule out cycles among the ordered locks.
- Use in-process monitors only for state the process actually owns.
- Use tests to reconstruct bad interleavings and dumps to inspect live waits.
