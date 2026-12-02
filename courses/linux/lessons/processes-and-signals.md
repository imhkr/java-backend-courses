# Processes and Signals

You have two copies of `OrderWorker` running on a Linux host: one processes test orders, and the other is the copy you want to replace. Each copy is a process, a running instance of a program with its own memory and operating-system resources. Both appear as `java`. Which one do you stop?

You try `Ctrl+C` in the terminal where you ran the test copy. It stops that copy instead. The terminal knows which job is in the foreground; it has no idea which copy belongs to the release. Searching for `java` is no better when both processes have the same name.

On the next run, you record the process ID, or PID, that Linux assigns to the release copy. You send a signal, a notification that Linux delivers to a process, to that PID alone. The command succeeds, but the worker is still finishing order 101. Sending the notification and observing the exit are separate operations.

The replacement goes better once you separate those operations. You request a stop, let the worker finish work it already accepted, and wait for its exit before starting the replacement. That is a graceful stop: the application gets time to leave its work in a known state.

**Process and signal management means identifying the running instance you intend to control, sending it the appropriate operating-system notification, and verifying what happened afterward.**

## Identify the Process Before You Signal It

A command line tells you what a process was asked to run. A PID identifies one running instance within the current PID namespace, which is the kernel’s scope for assigning and looking up process IDs. Two copies can have identical command lines but different PIDs. Linux can also reuse a PID after the old process exits and its exit status is collected, so a PID from yesterday’s log is not safe to use today.

When Bash starts an external command in the background with `&`, it launches a child process. The child’s parent process ID, or PPID, identifies its parent. For a simple background command such as `java ... &`, Bash exposes the child’s PID in `$!`. Capture it immediately: another background launch replaces that value.

```mermaid
flowchart LR
    Bash["Bash parent"] -->|"Starts"| Java["Java child"]
    Bash -->|"Records"| PID["Captured PID"]
    PID -->|"Identifies"| Java
    Java -->|"Exits with"| Status["Child exit status"]
    Status -->|"Collected by"| Bash
```
1. `Bash parent` starts `Java child`, so the launch has an owner that can observe its termination.
2. `Bash parent` records `Captured PID` from `$!`, before a later launch overwrites it.
3. `Captured PID` identifies `Java child` while that instance is alive. A stop command can target it without matching a name.
4. `Java child` eventually exits. Linux keeps a `Child exit status` so the result is available even if the parent has not asked for it yet.
5. `Bash parent` collects `Child exit status`. The shell’s `wait` command lets you obtain the result for a child of that shell.

A process group is a set of processes that the shell can control as one job. Its identifier is the PGID. A session is a collection of process groups; its identifier is the SID. In a normal interactive terminal with job control, a pipeline can have several processes in one group. When the terminal recognizes `Ctrl+C` as its interrupt character, it sends `SIGINT`, the interrupt signal, to the foreground process group. It does not search for a process that happens to be called `java`.

Use `ps` to inspect the relationship. On Linux, the first command shows the current shell; the second lists the same fields across visible processes. `stat` contains a state letter and may include additional flags. `args` shows the command line for inspection, not as proof of identity.

```bash
ps -p "$$" -o pid,ppid,pgid,sid,stat,args
ps -eo pid,ppid,pgid,sid,stat,args
```

To request that one process terminate, send `SIGTERM`, the conventional termination request. Despite its name, the `kill` command sends the signal you specify; it does not tell you whether the application stopped. Use the PID you captured for the current launch, not a broad command-line pattern. With `kill`, a target of `0` addresses the caller’s process group, and a negative target less than `-1` addresses a process group. Those are different operations from targeting one positive PID.

**Key points**
- Capture `$!` immediately after launching a simple background command.
- A PID identifies one instance; a PGID identifies a job’s process group.
- `Ctrl+C` targets the terminal’s foreground group, not a service name.

## Give the Java Worker a Stop Path

Linux can deliver the request, but only the application knows when an order is safe to leave. In this example, admission is the moment the worker reserves an order for processing. Draining means closing admission and finishing orders that were already reserved. The example has one worker and no network or database, so you can see the process behavior without mixing it up with a dependency failure.

A shutdown hook is a registered Java thread that the JVM starts during orderly shutdown. `OrderWorker` uses a hook to close admission. The main thread does the work and decrements a `CountDownLatch` when its loop ends. A latch is a synchronization object that lets another thread wait until a count reaches zero. Here the count starts at one because there is one work loop to finish.

```mermaid
flowchart TD
    Register["Register hook"] --> Claim["Claim order"]
    Claim -->|"Order reserved"| Work["Finish order"]
    Work --> Claim
    Claim -->|"Gate closed"| Done["Count down latch"]
    Hook["Shutdown hook"] --> Gate["Close admission"]
    Gate --> Await["Wait up to four seconds"]
    Done -->|"Lets await return true"| Await
    Await -->|"Latch reached zero"| Return["Return from hook"]
    Await -->|"Timeout"| Return
    Await -->|"Interrupted; restore interrupt flag"| Return
```
1. `Register hook` happens before the main thread reaches `Claim order`, so normal work starts only after the stop path is registered.
2. If `Claim order` reserves an order, the main thread goes to `Finish order`, then tries to claim again. If admission is closed, it instead goes to `Count down latch`.
3. `Shutdown hook` runs on a separate thread. It goes to `Close admission`, changing the same state that `Claim order` reads, then to `Wait up to four seconds`.
4. If `await` returns `true`, the latch reached zero. It can return immediately if the loop already ended. The latch does not distinguish a normal end from an exception.
5. If `await` times out, the hook logs the timeout and returns. If `await` throws `InterruptedException`, the hook restores its own interrupt flag, logs the interruption, and returns.

Save this as `src/main/java/com/example/signals/OrderWorker.java`. A two-second sleep stands in for processing one order. The worker uses `-1` to mean no order is admitted.

```java
package com.example.signals;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

public final class OrderWorker {
    private final CountDownLatch stopped = new CountDownLatch(1);
    private boolean accepting = true;
    private long nextOrderId = 101;

    public static void main(String[] args) throws InterruptedException {
        OrderWorker worker = new OrderWorker();
        Runtime.getRuntime().addShutdownHook(
                new Thread(worker::shutdown, "order-shutdown")); // Register before taking work.
        System.out.printf("READY pid=%d%n", ProcessHandle.current().pid());
        worker.run();
    }

    private void run() throws InterruptedException {
        try {
            while (true) {
                long orderId = claimNextOrder();
                if (orderId == -1) {
                    return;
                }
                System.out.printf("START order=%d%n", orderId);
                TimeUnit.SECONDS.sleep(2);
                System.out.printf("DONE order=%d%n", orderId);
            }
        } finally {
            stopped.countDown();
        }
    }

    private synchronized long claimNextOrder() {
        return accepting ? nextOrderId++ : -1; // Check and reserve under the same lock.
    }

    private synchronized void closeAdmission() {
        accepting = false;
    }

    private void shutdown() {
        closeAdmission();
        System.out.println("DRAIN start");
        try {
            if (stopped.await(4, TimeUnit.SECONDS)) {
                System.out.println("DRAIN complete");
            } else {
                System.out.println("DRAIN timed out");
            }
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            System.out.println("DRAIN interrupted");
        }
    }
}
```

Both `synchronized` methods use the same lock. If `claimNextOrder()` obtains it first, the order is already admitted even if its `START` line appears after `DRAIN start`. If `closeAdmission()` obtains it first, no new order is reserved. Neither the simulated work nor the latch wait holds the lock. Otherwise, the hook could prevent the very thread it needs from making progress.

Compile and launch it from an interactive Bash 5.1 or later shell on Linux with Java 25 installed:

```bash
mkdir -p out
javac -d out src/main/java/com/example/signals/OrderWorker.java
java -cp out com.example.signals.OrderWorker &
worker_pid=$!
```

Wait for `READY` and check that its PID matches the captured value. Then run these commands in the same shell. `wait -f` waits for termination rather than returning merely because the job changed state, such as when it was suspended.

```bash
ps -p "$worker_pid" -o pid,ppid,pgid,sid,stat,lstart,args
kill -TERM "$worker_pid" # Request a stop from this instance only.
if wait -f "$worker_pid"; then
    status=0
else
    status=$?
fi
printf 'worker exit status: %s\n' "$status"
```

If an order was in progress, expect its `DONE` line before `DRAIN complete` on the normal path. The latch confirms the loop ended, not that a real order was stored. Its `finally` block also runs if the loop exits with an exception. In a real worker, confirm successful processing from the record that proves it, such as a committed transaction.

**Key points**
- Register the hook before accepting work or reporting readiness.
- Close admission and reserve work under the same synchronization rule.
- Bound the hook’s wait and distinguish a stopped worker from successful work.

## Under the Hood

Three things are configured before you type `kill`. Linux has created the Java process and its threads. A standard Linux HotSpot launch has set up handling for shutdown signals, including `SIGTERM`. Your application has registered the `order-shutdown` thread but has not started it. Keeping those steps separate explains why a signal can arrive before the application is ready to drain.

At the kernel level, each schedulable Linux thread has a `task_struct`, the kernel record used to track that thread. The JVM’s Linux threads belong to one thread group, and the group’s ID is the PID you normally see for the Java process. Signal dispositions, the rules for what to do with each signal, are shared in the process. A signal mask, which records signals to block from delivery, belongs to an individual thread. A process-directed `SIGTERM` is not a request to run Java code on the main thread.

In the JDK, `Runtime.addShutdownHook()` delegates to `java.lang.ApplicationShutdownHooks`. It keeps registered hook threads in an `IdentityHashMap`, a map that distinguishes thread objects by identity. At this point the hook is just a thread object in the registry. Registration does not interrupt the main thread or consume a running OS thread for the hook.

The sequence below shows one ordering for a signal sent by Bash. On a multicore host, Linux can deliver the signal on another CPU before the sending shell gets back to user code. The important distinction is that the send and the exit have separate results.

```mermaid
sequenceDiagram
    participant B as Bash
    participant L as Linux
    participant V as HotSpot
    participant S as Shutdown
    participant H as Hook
    B->>L: Send SIGTERM to PID
    L-->>B: Signal request accepted
    L->>V: Deliver SIGTERM to a thread
    V->>S: Enter JVM shutdown
    S->>H: Start registered hook
    par Hook thread
        H->>H: Close admission, await latch, and return
    and Shutdown thread
        S->>S: Join all registered application hook threads
    end
    S->>L: Exit Java process
    L-->>B: Notify with SIGCHLD
    B->>L: Reap child
    L-->>B: Return child status
```
1. `Bash` runs its `kill` builtin and asks `Linux` to send `SIGTERM` to the PID. The kernel resolves the target and checks whether the sender has permission. For this lab, both processes run under the same account.
2. `Linux` returns `Signal request accepted` to `Bash` if the send succeeds. That result does not wait for a handler, a finished order, or an exit.
3. `Linux` delivers the process-directed signal to an eligible thread in `HotSpot`. If delivery is blocked in every thread, it can remain pending, meaning it has been generated but not delivered. The main thread need not be the one selected.
4. `HotSpot` receives the signal in native code and hands it off to JVM signal dispatch. The JDK’s `java.lang.Terminator` handler enters `Shutdown`. The kernel does not call your Java hook; the JVM first moves the work out of native signal-handler context.
5. `Shutdown` runs the registered application-hook step. `ApplicationShutdownHooks.runHooks()` starts the registered threads, including `Hook`, and waits for them with `Thread.join()`. Hooks can run concurrently; no order between separate application hooks is guaranteed.
6. `Hook` closes admission, waits on the latch, and finishes. In the normal drain, the main thread finishes its admitted order and opens the latch. `Shutdown` proceeds once all hooks finish, not just this one.
7. `Shutdown` completes JVM termination. `Linux` tears down the process, keeps its exit status, and normally notifies `Bash` with `SIGCHLD`, the signal for a child status change.
8. `Bash` reaps the child, meaning it collects the status and allows Linux to release the remaining process record. The kernel returns the status to `Bash`, which can reap the child before you explicitly invoke the shell’s `wait` builtin.

A standard HotSpot termination handler uses the signal number to form the exit status. `SIGTERM` is signal 15 on Linux, so you will normally see status `143` in this lab even after a clean drain. Bash also represents death directly from a fatal signal as `128` plus its number. Consequently, `143` by itself does not prove which path ran. Check the drain evidence as well.

`SIGKILL`, the forced termination signal, has no user-space handler. Linux does not let a process catch, block, or ignore it. It does not enter `ApplicationShutdownHooks` at all. An orderly JVM stop is also not guaranteed for every launch configuration: for example, with HotSpot’s `-Xrs` option, do not assume `SIGTERM` takes the Java shutdown path.

### See It Yourself

Start a fresh copy as before and inspect it while it is alive. The lightweight process ID (`lwp` in `ps`) is the ID of an individual Linux thread. Notice the one process ID and the multiple thread IDs.

```bash
ps -L -p "$worker_pid" -o pid,lwp,stat,comm
awk '/^(State|Tgid|Pid|PPid|Threads|SigPnd|ShdPnd|SigBlk|SigIgn|SigCgt):/' \
    "/proc/$worker_pid/status"
```

`/proc` is Linux’s virtual filesystem for process information. `SigPnd` shows thread-pending signals for the thread whose status you read; `ShdPnd` shows shared pending signals. `SigBlk` is that thread’s mask, so the process-level path above shows the leader’s mask, not all threads’ masks. `SigIgn` and `SigCgt` identify ignored and caught signals. The masks are hexadecimal snapshots. A zero pending mask does not tell you whether a signal was delivered just before the read.

For a live delivery trace, stop and wait for that copy, then start this one if `strace` is installed. `strace` observes kernel interactions, including signals. In a second terminal, send `SIGTERM` to the Java PID on the `READY` line, not to the tracer’s PID. Compare the trace’s signal event with the application’s `DRAIN` lines: one shows delivery, the other shows what Java did with it.

```bash
strace -f -e trace=none -e signal=SIGTERM \
    java -cp out com.example.signals.OrderWorker
```

**Key points**
- Linux delivers the signal to an eligible OS thread; the JVM starts the Java hook.
- Hooks run concurrently and can delay process exit.
- Signal acceptance, signal delivery, hook completion, and child exit are distinct events.

## Shutdown Under Load

A common failure starts with a launcher script. Your shell captures the launcher’s PID, but the launcher starts Java as a separate child. When you send `SIGTERM` to the launcher, Linux targets only that process. Waiting for a child does not make Bash forward signals to it. The launcher can disappear while Java keeps taking orders.

This is the wrong wrapper for a script whose only job is to launch Java:

```bash
#!/usr/bin/env bash
java -cp out com.example.signals.OrderWorker "$@" &
child_pid=$!
wait "$child_pid" # Waiting does not forward SIGTERM to Java.
```

Use the following as `run-worker.sh`. The Bash `exec` builtin replaces the script process with the Java program. On Linux, a successful `execve(2)` replaces the program image without changing the PID. Once `READY` appears, the PID captured when starting the wrapper refers to Java itself.

```bash
#!/usr/bin/env bash
exec java -cp out com.example.signals.OrderWorker "$@" # Keep the PID when Java replaces Bash.
```

If a wrapper really does own several children, replacing itself with one of them may be the wrong design. Something has to own the lifetime of all the children, signal the right targets, and collect their statuses. A signal to a parent PID is not a signal to its whole descendant tree. Prefer a service manager, a separate program that owns service lifetime, over a wrapper that only keeps a list of PIDs and hopes they still refer to the same processes.

A production stop also needs a deadline owned outside the JVM. Imagine the manager allows ten seconds from sending `SIGTERM` before escalating, the worker has four seconds to drain, and each remaining dependency call has a two-second timeout. Those numbers are a starting policy, not a guarantee. The four-second latch wait does not bound a blocked log write, other shutdown hooks, or the time before the hook starts.

```mermaid
flowchart TD
    Term["Send SIGTERM"] --> Wait["Wait until deadline"]
    Wait -->|"Exit observed"| Record["Record exit"]
    Wait -->|"Deadline expires"| Check["Check stop policy and original process handle"]
    Check -->|"Escalation authorized and exit not observed"| Kill["Send SIGKILL through the original handle"]
    Check -->|"Not authorized or no stable handle"| Inspect["Do not escalate"]
    Check -->|"Exit observed"| Record
    Kill --> Observe["Observe exit and reap"]
```
1. `Send SIGTERM` gives the process a chance to act. `Wait until deadline` bounds how long its owner will wait before deciding whether to escalate.
2. If the process exits within the window, take `Record exit`. Keep the status and the application’s drain result; they answer different questions.
3. At the deadline, check the stop policy and use the stable handle acquired for the original process. If exit has already been observed, record it instead of signaling.
4. If policy authorizes escalation and exit has not been observed, send `SIGKILL` through the original handle. If the process exits before the send, the handle cannot target its replacement. Observe exit and collect the status. If policy does not authorize escalation or the handle is unavailable, do not fall back to the old numeric PID.

Avoid writing escalation as “sleep ten seconds, then kill whatever has the old PID.” Comparing a start time and command line can catch obvious mistakes, but the process can still exit between inspection and the next send. Linux offers a PID file descriptor, a kernel handle to a particular process instance, for callers that need stronger identity than a number. A supervisor can acquire one with `pidfd_open(2)` and signal that instance with `pidfd_send_signal(2)`.

Under load, make closing admission happen before waiting for completion. For a queue worker, stop reserving new messages. Decide separately whether to finish messages already reserved but not yet executing. If shutdown must finish every reserved order, uncapped reservations leave no fixed bound on the amount of work to drain, even if each order normally finishes quickly.

Design for an interrupted drain. If an order changes durable state, such as a database row, commit that change before acknowledging the message as processed. There can still be a crash between the commit and the acknowledgment. Use the order ID to make a retry safe rather than assuming a signal will always give the application enough time to finish.

**Key points**
- Use `exec` for a wrapper that only launches one Java process.
- Stop admitting work first; bound dependency calls and the total stop window separately.
- Escalate only against the same process, after the deadline and according to policy.

## What Signals Are NOT

Choose the mechanism based on what you need to control or learn.

```mermaid
flowchart TD
    Need["What do you need?"]
    Need -->|"Request process stop"| Process["Send SIGTERM"]
    Need -->|"Cancel one Java task"| Task["Use application cancellation"]
    Need -->|"Know whether it exited"| Exit["Collect exit status"]
    Need -->|"Know whether it serves"| Health["Check application health"]
```
1. `What do you need?` separates actions that change something from checks that tell you what happened.
2. For `Request process stop`, choose `Send SIGTERM`. The process gets a chance to shut down without the caller knowing about its Java threads.
3. For `Cancel one Java task`, choose `Use application cancellation`. The application knows which task owns the work.
4. For `Know whether it exited`, choose `Collect exit status`. The process owner can distinguish exit from a successful send.
5. For `Know whether it serves`, choose `Check application health`. Test the behavior you need, such as whether the worker is accepting new orders.

### Not an Application Command

`SIGTERM` carries the request to terminate, not an order ID, a drain deadline, or a reply address. Standard signals can coalesce: multiple occurrences of the same signal can become a single pending signal rather than one delivery per send. Sending `SIGTERM` twice is not a reliable way to express two phases of shutdown.

Likewise, do not assume `SIGHUP` means “reload configuration.” That is an application convention, not a Linux rule, and a standard HotSpot launch can use `SIGHUP` to initiate shutdown. If you need an authenticated reload with validation and a result, give it an application or service-management interface that can report those outcomes.

### Not Java Thread Cancellation

Java interruption is a cooperative request to a thread. Methods such as `Thread.sleep()` react to it by throwing `InterruptedException`. A Linux `SIGTERM` does not set the main Java thread’s interrupt flag. The sample worker stops because its hook changes admission state, not because Linux interrupts the order’s sleep.

`SIGSTOP`, the uncatchable suspend signal, demonstrates the difference. It stops the process from executing; it does not drain work or release locks. `SIGCONT`, the continue signal, resumes it. A paused worker can still hold resources other processes depend on. Use that pair for controlled observation, not as a substitute for shutdown.

### Not Proof That a Service Exited or Is Healthy

`kill -0` checks whether the kernel can find a target and whether the caller can signal it, without sending a signal. It cannot tell you whether Java is processing orders. It can even succeed for a zombie, an exited process whose parent has not yet collected its status. In `ps`, `Z` marks that state. Sending another signal cannot reap it; its parent, or the process that adopts it, must collect the status.

This is the wrong check for a worker launched in your shell, followed by the right one:

```bash
kill -0 "$worker_pid" # Wrong as an exit or readiness check.
wait -f "$worker_pid" # Right for collecting this shell child's exit status.
```

On a different terminal that did not launch the process, you cannot use Bash `wait` to collect that child’s exit. Ask the process owner for its result. If the process still exists but `ps` shows `D`, it is in an uninterruptible kernel wait, often related to I/O. Even a successful `SIGKILL` send does not promise immediate disappearance if the process is stuck in such a wait.

**Key points**
- Standard signals are notifications, not a command queue.
- Suspending a Linux process, interrupting a Java thread, and draining a worker do different things.
- Use the process owner for exit status and application behavior for health.

## Putting It All Together

Verify the release procedure with two separate runs. In the first, prove that the launcher PID becomes the Java PID, that `SIGTERM` starts a drain, and that the child exits. In the second, use a disposable copy to see what evidence is absent after a forced stop.

```mermaid
flowchart TD
    Launch["Launch worker"] --> Ready["Match READY PID"]
    Ready -->|"Graceful run"| Term["Send SIGTERM"]
    Ready -->|"Disposable run"| Kill["Send SIGKILL"]
    Term --> Drain["Inspect drain log"]
    Kill --> Force["Check for no drain"]
    Drain --> Status["Compare exit evidence"]
    Force --> Status
```
1. `Launch worker` starts the wrapper as a fresh child. `Match READY PID` checks that `exec` left Java at the PID you captured in Bash.
2. For `Graceful run`, `Send SIGTERM` and `Inspect drain log` to see whether the loop finished within its window.
3. For `Disposable run`, `Send SIGKILL` and `Check for no drain`. The forced stop should produce no hook output because no hook starts.
4. `Compare exit evidence` uses the child status and the application log together. A number alone does not tell you whether admitted work finished.

Run the graceful case with your compiled classes and `run-worker.sh`:

```bash
bash ./run-worker.sh > worker.log 2>&1 &
worker_pid=$!
printf 'launcher pid: %s\n' "$worker_pid"
tail -n 6 worker.log
```

Repeat `tail` until `READY` appears and confirm the PID matches. If the log is still empty, do not signal yet. After `READY`, ideally while an order is active, run:

```bash
kill -TERM "$worker_pid"
if wait -f "$worker_pid"; then
    status=0
else
    status=$?
fi
printf 'graceful run status: %s\n' "$status"
tail -n 12 worker.log
```

Look for `DRAIN start` and `DRAIN complete`. For an order already reserved when admission closed, `DONE` should appear before `DRAIN complete` in this normal demo. If the hook won the lock between orders, there may be no order left to finish. Both are valid outcomes. A timeout is a different outcome and should be visible in the log.

Now start a new, disposable copy with its own log and capture its fresh PID:

```bash
bash ./run-worker.sh > worker-killed.log 2>&1 &
forced_pid=$!
printf 'disposable pid: %s\n' "$forced_pid"
```

Use `tail -n 6 worker-killed.log` to confirm `READY` and match the printed PID before continuing. Only target this lab process:

```bash
kill -KILL "$forced_pid" # This disposable copy cannot run its shutdown hook.
if wait -f "$forced_pid"; then
    status=0
else
    status=$?
fi
printf 'forced run status: %s\n' "$status"
tail -n 12 worker-killed.log
```

Bash normally reports `137` for this forced run. An order may have a `START` line without a `DONE` line. There should be no `DRAIN` lines. That contrast gives you a useful release check: a stop is not complete when your command returns; it is complete when the right process has exited and you know what happened to the work it owned.

**Key points**
- Check the captured PID against the JVM’s readiness line.
- Verify an orderly drain with both process exit and application evidence.
- Plan for recovery when the process exits without running any cleanup.
