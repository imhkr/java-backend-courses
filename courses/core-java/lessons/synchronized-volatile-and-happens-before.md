# synchronized, volatile and happens-before

Your pickup service has one slot left. Two request threads read the count before either updates it. Both confirm a booking. The count ends at zero, so the dashboard looks right even though the warehouse now owes two customers the same slot.

You make the count `volatile`. That gives each read and write of the count a well-defined ordering, but it does not make the whole booking decision indivisible. Both threads can still read `1` before either stores `0`.

You put the check and the decrement inside one `synchronized` block. Now a request that reaches the block while another request is booking must wait. Once it enters, it sees the count left by the previous request.

The service also has a pickup policy that an administrator can replace while requests are running. That is a different problem: readers need one complete version, not exclusive access. One `volatile` reference to a policy that never changes after construction is enough.

The Java Memory Model, or JMM, specifies what values threads may observe when they share memory. It lets you explain both fixes without assuming anything about how quickly a processor or a thread runs.

**A happens-before relationship is a rule of the Java Memory Model that orders two actions and constrains which writes the later action can observe.**

## Separate Visibility From Atomicity

**Visibility** is about what a read can observe. If one request stores `0`, under what conditions must another request see that change? **Atomicity** is about what can happen in the middle of an operation. Can another request act between the check for an available slot and the decrement? These questions have different answers even when they concern the same field.

Here is the version that addresses the field access but not the booking decision. Save it as `VolatileSlots.java`. For the Java examples that follow, name each file after its public class.

```java
package com.example.pickup;

public final class VolatileSlots {
    private volatile int remaining;

    public VolatileSlots(int capacity) {
        if (capacity < 0) {
            throw new IllegalArgumentException("Capacity cannot be negative");
        }
        remaining = capacity;
    }

    public boolean tryReserve() {
        int observed = remaining;
        if (observed == 0) {
            return false;
        }
        remaining = observed - 1; // This write does not include the earlier check.
        return true;
    }

    public int remaining() {
        return remaining;
    }
}
```

```mermaid
flowchart TD
    firstread["Request A reads 1"] --> secondread["Request B reads 1"]
    secondread --> firstwrite["Request A stores 0 and succeeds"]
    firstwrite --> secondwrite["Request B stores 0 and succeeds"]
```
1. **Request A reads 1** and keeps that value in its own local variable. It can pass the zero check without changing the shared count.
2. **Request B reads 1** before A writes. B has its own local variable and passes the same check.
3. **Request A stores 0 and succeeds** using the `1` it already read. The shared count changes, but B's local variable does not.
4. **Request B stores 0 and succeeds** using its own earlier `1`. The arrows show one possible execution: two successful calls, one slot consumed in the count.

Neither thread has to see a stale value for this bug to occur. Both reads happen before either write in this execution, so `1` is the right answer to both reads. The bug is that the method makes a promise based on a value that another thread can act on before the promise is recorded. That is a **race condition**: correctness depends on how the threads' actions are interleaved.

The rule you want is an **invariant**, a condition that must stay true across operations. Here, a successful call must consume one distinct slot. Merely checking that `remaining` never becomes negative does not test that invariant. In the broken version, the field stays within bounds while the method returns too many successes.

Changing the code to use `remaining--` does not fix the decision. Decrementing a field still requires reading its value, subtracting, and writing the result. And even an indivisible decrement would not, by itself, make an earlier availability check part of the same operation. The unit you need to protect is the decision and its change to state.

**Key points**
- Visibility answers what a read can see; atomicity answers what can intervene in an operation.
- A `volatile` read followed by a `volatile` write is not one atomic operation.
- Test the business invariant: one distinct slot per successful reservation.

## Choose One Synchronization Rule

A **monitor** is the lock every Java object can serve as. A thread must acquire that monitor to enter a `synchronized` block using the object. Only one thread can own the monitor at a time. A **critical section** is the code you protect by requiring that ownership.

For reservations, use a private object as the monitor and require the same monitor for every access to `remaining`. The count no longer needs to be `volatile`: the monitor controls both access to the operation and visibility between callers.

```java
package com.example.pickup;

public final class LockedSlots {
    private final Object guard = new Object();
    private int remaining;

    public LockedSlots(int capacity) {
        if (capacity < 0) {
            throw new IllegalArgumentException("Capacity cannot be negative");
        }
        remaining = capacity;
    }

    public boolean tryReserve() {
        synchronized (guard) { // The check and decrement use one monitor.
            if (remaining == 0) {
                return false;
            }
            remaining--;
            return true;
        }
    }

    public int remaining() {
        synchronized (guard) { // Readers follow the same rule as writers.
            return remaining;
        }
    }
}
```

`guard` is `final` so the reference cannot be replaced, and private so callers cannot acquire it and unexpectedly hold up booking. The lock is associated with the identity of that object, not with its variable name or with `remaining`. Two instances of `LockedSlots` have two different guards. That is useful if they represent separate pools of slots; it is a bug if you intend both instances to enforce the same capacity.

The policy has different needs. A **snapshot** represents one complete version of some state. An **immutable** snapshot cannot change after construction. **Publication** is making its reference available to other threads; it is safe when readers have a memory-ordering guarantee for the state they read through that reference. Publish the whole policy with one `volatile` store and let each request select one version with one `volatile` read.

```java
package com.example.pickup;

public final class PickupPolicy {
    private volatile Rules current = new Rules(true, 1);

    public void replace(boolean accepting, int maxParcels) {
        current = new Rules(accepting, maxParcels); // Publish one complete version.
    }

    public Rules current() {
        return current;
    }

    public record Rules(boolean accepting, int maxParcels) {
        public Rules {
            if (maxParcels < 1) {
                throw new IllegalArgumentException("Parcel limit must be positive");
            }
        }

        public boolean allows(int parcelCount) {
            return accepting && parcelCount > 0 && parcelCount <= maxParcels;
        }
    }
}
```

```mermaid
flowchart TD
    change["What must the update do?"]
    change -->|"Decide from shared state"| monitor["Protect the operation with one monitor"]
    monitor --> accesses["Use that monitor for every access"]
    change -->|"Replace a complete version"| snapshot["Publish one immutable snapshot"]
    snapshot --> readonce["Read the reference once per decision"]
```
1. **What must the update do?** distinguishes an operation that depends on current state from one that already has a complete replacement.
2. **Protect the operation with one monitor** is the reservation path. The next count depends on the current count, so no other request may intervene between checking and changing it.
3. **Use that monitor for every access** keeps readers in the same ordering as writers instead of giving them a separate, unprotected path.
4. **Publish one immutable snapshot** is the policy path. The administrator supplies both values, and a single reference holds the entire replacement.
5. **Read the reference once per decision** keeps a request on the same policy version even if the administrator replaces it while the request is running.

`Rules` is immutable because both components are primitive values. A record containing a mutable list would not automatically make the list immutable. If you publish an object whose contents can change, you still need a rule for those changes.

The snapshot design avoids a monitor acquisition on each policy read, at the cost of allocating a new object per replacement. It works when concurrent replacements may overwrite one another: whichever store is last in the volatile ordering wins. Do not use it unchanged for an operation such as “increase the current limit by one.” Two administrators could derive the same replacement from the same old limit, just as the two requests derived `0` from the same count.

**Key points**
- Guard a decision and its state change with the same monitor.
- Safely publish complete, immutable policy versions through one `volatile` reference.
- Read the policy reference once per decision; replacement is not a merge.

## Under the Hood

### What the Compiler Builds

When `javac` compiles `synchronized (guard)`, it emits `monitorenter` and `monitorexit`. The block evaluates `guard` on entry and uses that same object to exit. The compiled method has a normal exit path and an exception-handling path that releases the monitor and rethrows the exception. A `return` inside the block also releases the monitor before control returns to the caller.

Declaring a method `synchronized` represents the same kind of locking differently. The compiler sets `ACC_SYNCHRONIZED` in the method's class-file flags rather than emitting explicit monitor instructions for the method's own lock. The JVM acquires the receiver's monitor for an instance method. For a static method, it uses the `Class` object for the class that declares the method. In either case it releases the monitor when the method completes, including when it throws.

A monitor is **reentrant**: the thread that owns it can acquire it again. If a guarded method calls another method that takes the same monitor, that thread does not block on itself. Each acquisition needs a matching release, and a competing thread cannot enter until the owner has exited all those acquisitions.

### What the Threads Do

Consider one execution of `LockedSlots` with one slot left. `Guard` is the monitor associated with the private object. `Remaining` is the ordinary `int` field; it does not acquire any lock on its own.

```mermaid
sequenceDiagram
    participant first as Req A
    participant guard as Guard
    participant count as Remaining
    participant second as Req B
    first->>guard: Enter monitor
    guard-->>first: Acquired
    first->>count: Read remaining
    count-->>first: 1
    second->>guard: Try to enter
    guard-->>second: Cannot enter yet
    first->>count: Store 0
    first->>guard: Exit monitor
    guard-->>second: Acquired
    second->>count: Read remaining
    count-->>second: 0
    second->>guard: Exit monitor
```
1. **Req A** enters **Guard** and acquires ownership. Only then can A run the critical section.
2. **Req A** reads **Remaining** and gets `1`. It can proceed with the reservation because a slot is available.
3. **Req B** tries to enter **Guard**. B cannot enter yet because A still owns it, so B cannot read the count from inside the block.
4. **Req A** stores `0` in **Remaining**, then exits **Guard**. A's method can now return `true`.
5. **Req B** acquires **Guard** in this execution. The release made acquisition possible; it did not promise that B would be the next owner if other threads were also competing.
6. **Req B** reads **Remaining** and gets `0`. B exits **Guard** on the early return and reports `false` without changing the count.

Those are the JVM's required effects. HotSpot, the JVM implementation used here, does not allocate an operating-system mutex for every object at startup. When you construct `LockedSlots`, `new Object()` creates the guard object. At run time, the uncontended lightweight locking path uses bits in the object's header and a lock stack associated with the executing thread. An atomic update to the lock state lets a thread try to acquire ownership without sending an uncontended call through the full contention path.

When lightweight locking cannot handle the acquisition, HotSpot can associate the object with an `ObjectMonitor`, a runtime structure that tracks ownership and contenders. A contender may retry or be parked, meaning it stops running until it can be scheduled to try again. These are HotSpot implementation choices, not timing or fairness guarantees made by `synchronized`.

### Why the Second Reader Sees Zero

**Program order** is the order of actions within a thread as described by its execution. The JMM also defines a **synchronization order**, a total order over synchronization actions, such as monitor acquisitions and releases, consistent with each thread's program order. It describes which executions are legal; it is not a queue or log the JVM maintains for every ordinary field access.

A monitor unlock **synchronizes-with** every subsequent lock of that same monitor in synchronization order. Every synchronizes-with edge is also a happens-before edge, whether the two actions occur in the same thread or in different threads. Happens-before also follows program order and is transitive: if one action happens-before a second, and the second happens-before a third, the first happens-before the third.

Apply that to the diagram. A's store of `0` comes before A's unlock in A's program order. A's unlock synchronizes-with B's acquisition of `Guard`. B's acquisition comes before B's read in B's program order. Together, those edges order A's store before B's read. With no intervening write, B must see `0`. Mutual exclusion keeps B out while A is deciding; the happens-before chain explains what B can read when it gets in.

If B uses a different monitor, A's unlock does not supply that edge. Two conflicting accesses to an ordinary field from different threads, at least one a write, form a **data race** when neither happens-before the other. Using synchronization somewhere in each method is not enough; the actions must actually connect.

### What a Volatile Access Does Instead

For `PickupPolicy.current`, `javac` sets `ACC_VOLATILE` on the field. The bytecode still uses `putfield` and `getfield` for the store and load. When the JVM loads the class, it records the field's flags so it can treat accesses to that field as volatile. There is no `monitorenter` for reading the policy reference.

At run time, `replace` constructs and validates a `Rules` object before storing the reference. Those constructor actions precede the volatile store in the writer's program order. A volatile write synchronizes-with every subsequent read of the same variable in synchronization order, and the volatile read observes the latest write to that variable preceding it in that order. Once a request reads the new reference, its later accesses to the selected `Rules` follow the volatile read in its own program order. The chain makes the initialization visible to that request.

The guarantee applies to writes ordered **before** the volatile store. A volatile reference does not turn the fields of its target object into volatile fields, and it does not order arbitrary later mutations of that object. Immutability means the policy has no such mutations to coordinate.

HotSpot preserves these ordering rules in both interpreted and compiled execution. The exact machine instructions depend on the processor and the code the JVM generates. Neither rule requires a cache flush to main memory. The useful model is the ordering Java guarantees between actions, not a story about where a particular byte must travel.

### See It Yourself

Compile the examples and inspect their class files with `javap`, the JDK's class-file disassembler. Include `SplitGuardSlots.java` from the next section to compare a synchronized method with a synchronized block.

```bash
mkdir -p out
javac -d out LockedSlots.java PickupPolicy.java SplitGuardSlots.java
javap -classpath out -p -c -v \
  com.example.pickup.LockedSlots \
  com.example.pickup.PickupPolicy \
  com.example.pickup.SplitGuardSlots
```

Find `monitorenter`, `monitorexit`, and the exception table for `LockedSlots.tryReserve`. Compare that with `ACC_SYNCHRONIZED` on `SplitGuardSlots.remaining`. Finally, find `ACC_VOLATILE` on the private `PickupPolicy.current` field and compare it with the ordinary `getfield` instruction in the accessor. The distinction is in the field metadata, not in a different field-read opcode.

**Key points**
- A synchronized block has explicit monitor instructions; a synchronized method has a method flag.
- An unlock connects to subsequent acquisitions of the same monitor, not a different one.
- A volatile store publishes earlier writes through a subsequent read of the same variable.
- Use the happens-before chain to explain visibility, not a cache-flush analogy.

## What Breaks Under Load

The first production mistake is changing a method without checking which monitor it uses. Here, someone replaces a guarded getter with a `synchronized` method. Both methods still look protected in review.

```java
package com.example.pickup;

public final class SplitGuardSlots {
    private final Object guard = new Object();
    private int remaining = 10;

    public boolean tryReserve() {
        synchronized (guard) {
            if (remaining == 0) {
                return false;
            }
            remaining--;
            return true;
        }
    }

    public synchronized int remaining() {
        return remaining; // Acquires this, not guard.
    }
}
```

The successful booking releases `guard`. The dashboard's read acquires `this`. Those operations neither exclude one another nor establish visibility through a shared monitor. A quiet test may pass because its setup or thread coordination provides a different ordering. The fix is the getter in `LockedSlots`: acquire `guard`, just like the writer does. Review the identity of the monitor, not the presence of the keyword.

The second production mistake is keeping the right lock for too long. Suppose a developer adds a synchronous call to the audit service inside the reservation block. A competing request that tries to acquire the guard during the audit call must wait for the owner to release it.

```mermaid
flowchart TD
    owner["Request A owns Guard"] --> audit["Request A waits for audit service"]
    audit --> release["Request A releases Guard"]
    blocked["Requests B and C need Guard"] -->|"Wait for"| release
    release --> next["One contender acquires Guard"]
```
1. **Request A owns Guard** after it enters the reservation block, so no other request can make a reservation through that block.
2. **Request A waits for audit service** while it still holds the monitor. Time spent on the remote call lengthens the critical section.
3. **Request A releases Guard** when it leaves the block. If the remote call gets stuck and the block never exits, release never happens.
4. **Requests B and C need Guard** to check and change the count. Their arrow points to the release they are waiting for; neither can make progress on that operation in the meantime.
5. **One contender acquires Guard** after the release. B and C are eligible, but the monitor makes no promise about which caller enters next.

Keep the decision and update inside the block. Move unrelated I/O outside it, as the demo does with reporting. This is only correct if the I/O is not part of the same invariant. If you must durably record each accepted booking together with its audit entry, shortening the block does not provide that guarantee; you need a design that commits both pieces of state together.

Using virtual threads does not make one monitor serve multiple owners. Java 25 can generally suspend a virtual thread blocked on monitor acquisition without keeping its carrier, the platform thread that runs it, occupied. That saves a thread resource. It does not remove the wait or let another caller enter while the owner is waiting on the audit service.

To measure monitor contention, use **Java Flight Recorder**, the JDK's event recorder. Set `PID` to the process ID of the running service. Start the recording while it handles traffic, then print the contended monitor events after the recording finishes.

```bash
jcmd "$PID" JFR.start name=pickup settings=profile duration=30s \
  filename=/tmp/pickup.jfr
jfr print --events jdk.JavaMonitorEnter /tmp/pickup.jfr
```

A `jdk.JavaMonitorEnter` event records a contended acquisition. Its duration is time spent acquiring the monitor, not time the recorded thread held it after acquisition. Look at the stack traces to locate the code where callers wait. An empty result does not establish that contention is absent: event settings, duration thresholds, and the workload during the recording all affect what you see.

**Key points**
- Two synchronized methods can still use different monitors and fail to coordinate.
- Under contention, one slow lock owner can delay every caller that needs the same guard.
- Virtual threads reduce some thread costs; they do not remove monitor serialization.
- Use monitor events to find acquisition delays, then investigate the work done while holding the lock.

## What Java Synchronization Is NOT

### A Transaction Across Volatile Fields

A **transaction**, in the sense used here, makes a group of changes visible as one unit. Two volatile fields do not provide that property. This version of the pickup policy lets a reader observe values from two different versions.

```java
package com.example.pickup;

public final class SplitPickupPolicy {
    private volatile boolean accepting = true;
    private volatile int maxParcels = 1;

    public void replace(boolean accepting, int maxParcels) {
        if (maxParcels < 1) {
            throw new IllegalArgumentException("Parcel limit must be positive");
        }
        this.maxParcels = maxParcels; // Readers can run before the second store.
        this.accepting = accepting;
    }

    public boolean accepts(int parcelCount) {
        return accepting && parcelCount > 0 && parcelCount <= maxParcels;
    }
}
```

The administrator moves from accepting one parcel to accepting no bookings, with a new limit of three stored for later use. A two-parcel request should fail under both policies.

```mermaid
sequenceDiagram
    participant admin as Admin
    participant policy as Split policy
    participant request as Request
    admin->>policy: Write limit 3
    request->>policy: Read accepting
    policy-->>request: true
    request->>policy: Read limit
    policy-->>request: 3
    admin->>policy: Write accepting false
```
1. **Admin** writes `3` to the limit in **Split policy**. The acceptance flag has not changed yet.
2. **Request** reads the acceptance flag from **Split policy** and gets `true`, the old value.
3. **Request** reads the limit from **Split policy** and gets `3`, the new value. It accepts two parcels using a combination that was never meant to be a policy.
4. **Admin** writes `false` to the acceptance flag in **Split policy**, completing the change too late for that request.

Both volatile reads obey their guarantees. Reversing the writes rules out the schedule shown above, but not the same mixed result: the request can read `true` before either store and read `3` after both stores. `PickupPolicy` fixes the problem by publishing both values in one immutable object and reading the reference once.

### A Clock or a Scheduling Promise

Happens-before is not “the other thread probably ran by now.” Calling `Thread.sleep` delays the caller; it does not order another thread's ordinary writes with the caller's later reads. Increasing the sleep can make a test fail less often without making the code correct.

If you need a thread to finish before you report its results, use an untimed `Thread.join`, as in the final example. If you need visibility while a thread keeps running, use the synchronization rule for that state. Neither waiting for completion nor acquiring a monitor promises a particular thread schedule.

### A Lock Across Processes

A monitor coordinates threads using the same object in the same JVM. If two replicas of your service each create a `LockedSlots(10)`, they can each accept ten bookings. Their monitors cannot tell them that they are spending the same capacity.

If PostgreSQL owns that capacity, let it make the decision where the shared state lives. For example, with one row per `pickup_id` in `pickup_slot`, a conditional update combines the check and decrement:

```sql
UPDATE pickup_slot
SET remaining = remaining - 1
WHERE pickup_id = 42 AND remaining > 0; -- One updated row claims one slot.
```

The Java caller checks the affected row count and confirms the booking only after the transaction commits. With the default PostgreSQL isolation level, Read Committed, a concurrent updater that waits on the same row rechecks the condition against the updated row before proceeding. The database coordinates the competing updates; a JVM-local guard cannot.

**Key points**
- Multiple volatile fields do not become one atomic snapshot.
- Time passing is not a substitute for a happens-before edge.
- Put cross-process coordination where the shared state is owned.

## Putting It All Together

The service needs three guarantees. Each request must see one complete policy version. Exactly one of two eligible requests can take the last slot. The final report must run after both attempts finish. Those guarantees belong to three different operations: a volatile read, a monitor-protected reservation, and a thread join.

```java
package com.example.pickup;

public final class PickupDemo {
    public static void main(String[] args) throws InterruptedException {
        LockedSlots slots = new LockedSlots(1);
        PickupPolicy policy = new PickupPolicy();
        policy.replace(true, 3);

        Thread firstRequest = Thread.ofPlatform()
                .name("request-a")
                .unstarted(() -> reserve(policy, slots));
        Thread secondRequest = Thread.ofPlatform()
                .name("request-b")
                .unstarted(() -> reserve(policy, slots));

        firstRequest.start();
        secondRequest.start();
        firstRequest.join();
        secondRequest.join(); // Both attempts have finished before the report.
        System.out.println("Remaining slots: " + slots.remaining());
    }

    private static void reserve(PickupPolicy policy, LockedSlots slots) {
        PickupPolicy.Rules rules = policy.current(); // Use one policy version.
        boolean reserved = rules.allows(2) && slots.tryReserve();
        System.out.println(Thread.currentThread().getName() + ": " + reserved);
    }
}
```

```mermaid
flowchart TD
    setup["Main creates the one-slot pool and sets policy"]
    setup --> starta["Main starts Request A"]
    starta --> startb["Main starts Request B"]
    starta --> first["Request A reads policy and tries to book"]
    startb --> second["Request B reads policy and tries to book"]
    first --> joined["Main returns from both joins"]
    second --> joined
    joined --> report["Main reports remaining slots"]
```
1. **Main creates the one-slot pool and sets policy**, then starts A and B in that order. Each `start` orders the setup before the actions of the thread it starts. A can run before main starts B.
2. **Request A reads policy and tries to book** using the same two objects as B. A's selected policy allows two parcels, so A attempts the guarded reservation.
3. **Request B reads policy and tries to book** under the same policy. There is no arrow from A to B or B to A: either may acquire the guard first.
4. **Main returns from both joins** only after the requests have finished. The arrows from A and B are completion dependencies; main can begin waiting while either request is still running.
5. **Main reports remaining slots** after both requests finish. One eligible request consumed the last slot, and the other found none left.

```bash
mkdir -p out
javac -d out LockedSlots.java PickupPolicy.java PickupDemo.java
java -cp out com.example.pickup.PickupDemo
```

One request prints `true`, the other prints `false`, and `Remaining slots: 0` prints last. You cannot predict the winner or the order of the two request lines. A request can release the guard and be delayed before it prints, allowing the other request to print first.

The demo sets the policy before starting either worker, so `Thread.start()` already orders that initial setup with the requests' reads. The volatile field matters when an administrator replaces the policy **after** workers have started. Likewise, `slots.remaining()` would be safe to call without the joins because it uses the guard, but it could report `1` if called early. The joins solve completion: all actions in each thread happen-before the successful return from joining it.

Finally, the demo checks the policy and reserves in two separate steps. A request may select an open policy just before an administrator closes bookings, then reserve using that earlier decision. If closing bookings must prevent any later reservation from succeeding, the policy change and the booking decision must share a synchronization rule that covers both. The same code can be correct for snapshot-based decisions and wrong for a strict cutoff. Name the promise first, then build the ordering that makes it true.

**Key points**
- Use `volatile` for a complete policy version, `synchronized` for the booking invariant, and `join` for completion.
- A safe read can still be too early, and a coherent snapshot can still be older than the policy you now want enforced.
- Check the guarantee across the whole operation, not just at each field access.
