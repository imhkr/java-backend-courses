# Threads and the Java Memory Model

Your Java service has a request thread that reads route settings and a reload thread that replaces them. The first version stores the new route and its revision in two ordinary fields. During a rollout, a log entry reports revision `2` for a request that still goes to the old route. Both values are valid on their own. Together, they describe a configuration that never existed.

Adding a delay to the reload thread makes the symptom harder to reproduce. It does not answer the question that matters: after the reload thread writes a value, what makes a request thread entitled to read it? And if the request needs several values, what makes those values belong to the same revision?

The fixed version builds the replacement as one immutable snapshot: an object whose contents cannot change after construction. The reload thread publishes the snapshot through a `volatile` field, a field whose reads and writes participate in Java's ordering rules. Each request reads that field once. It can use the previous snapshot or the replacement, depending on when it reads, but it cannot assemble a third configuration from pieces of both.

To understand why, separate scheduling from correctness. Scheduling determines when a thread gets to run. The memory model determines which results are legal when threads read and write shared state. A test can show you one schedule; the memory model lets you reason about schedules you have never seen.

**The Java Memory Model (JMM) is the specification that defines which values Java threads may observe and how operations such as thread startup, termination, and volatile access constrain those observations.**

## Start With the Shared State

A thread is an independent path of execution through your program. Threads can refer to the same object: giving a worker a reference to `settings` does not copy the object. A local variable named `settings` may belong to one invocation of a method, while the object it refers to is shared by the reload thread and many request threads.

A *data race* exists when two threads access the same variable, at least one access is a write, and neither access is ordered before the other by the JMM's *happens-before* relation. Happens-before is a guarantee about memory effects, not a comparison of timestamps. If one action happens-before another, the earlier action's effects constrain what the later action may observe. Operations within one thread have program order; operations between threads need a rule that connects them.

```mermaid
flowchart LR
    A["Reload thread"] --> B["Write route"]
    B --> C["Write revision"]
    B --> D["Shared settings"]
    C --> D
    D --> E["Read revision"]
    D --> F["Read route"]
    E -->|request program order| F
    E --> G["Request result"]
    F --> G
```
1. The `Reload thread` performs `Write route` and then `Write revision` in its own program order.
2. `Write route` and `Write revision` update two separate fields in `Shared settings`. The arrows show how values move through the program, not happens-before guarantees.
3. The request's `Read revision` and `Read route` retrieve those fields independently from `Shared settings`, with no rule connecting them to the reload writes.
4. `Request result` combines the two observations. Nothing requires them to come from the same reload.

Here is the failing design and the snapshot alternative. The nested records describe values; the enclosing class gives both examples one compilable file, `RouteSettings.java`.

```java
package com.example.concurrency;

public final class RouteSettings {
    private RouteSettings() {
    }

    public record Snapshot(String route, int revision) {
    }

    public static final class PlainSettings {
        private String route = "primary";
        private int revision = 1;

        public void reload(String nextRoute, int nextRevision) {
            route = nextRoute;
            revision = nextRevision; // An ordinary write does not publish route.
        }

        public Snapshot current() {
            int observedRevision = revision;
            return new Snapshot(route, observedRevision);
        }
    }

    public static final class SnapshotSettings {
        private volatile Snapshot snapshot = new Snapshot("primary", 1);

        public void reload(String nextRoute, int nextRevision) {
            Snapshot next = new Snapshot(nextRoute, nextRevision);
            snapshot = next; // Publish the fully constructed replacement.
        }

        public Snapshot current() {
            return snapshot; // Capture one version for the whole operation.
        }
    }
}
```

An *atomic* access is one that cannot be observed in pieces. The individual `int` and reference accesses in `PlainSettings` are already atomic. The failure is that two atomic accesses are not one atomic operation. If the writer updates the route and pauses before updating the revision, a reader can get a mixed pair even on a machine that happens to show every write promptly and in source order. With a data race, you also cannot rely on such prompt, ordered visibility to begin with.

The record returned by `PlainSettings.current()` is immutable, but it only freezes the values the reader already collected. The fix is to create the record on the writing side, before exposing its reference. The `Snapshot` record here is immutable because its components are an `int` and an immutable `String`. A record containing an array would not gain that property just because the array reference is final.

This design fits a workload with many readers and a single writer replacing a small, complete configuration. The request does not have to wait for the reload to finish, and the reload does not have to wait for requests using the previous version. If the requirement is that no request may keep using the previous route once the reload returns, this design alone is insufficient: a request may already have captured the old snapshot.

**Key points**
- Atomic access to one field does not make a group of fields atomic.
- A snapshot must be built before publication, not reconstructed from unsynchronized reads.
- Decide whether a request may finish using an earlier snapshot.

## Under the Hood

*Publication* is making an object reference available to another thread. *Safe publication* gives the receiving thread the ordering needed to observe the object's initialized state. To trace it in `SnapshotSettings`, assume the application has already shared the holder itself safely and the reload thread writes the replacement into its `snapshot` field.

```mermaid
sequenceDiagram
    participant W as Reload
    participant S as Snapshot
    participant F as Field
    participant R as Request
    W->>S: Construct revision 2
    W->>F: Write reference
    R->>F: Read reference
    F-->>R: Revision 2 reference
    R->>S: Read route and revision
    S-->>R: Return matching values
```
1. `Reload` constructs `Snapshot` for revision `2`. The constructor writes the record components before returning the reference to the writer.
2. `Reload` writes that reference to `Field`, the `volatile` field `snapshot`. The constructor writes come before this volatile write in program order.
3. `Request` reads `Field`. In the execution shown, that volatile read follows the volatile write in the JMM's synchronization order.
4. `Field` gives `Request` the revision `2` reference. The write to the volatile field *synchronizes-with* the subsequent read of the same field, which creates a happens-before edge.
5. `Request` reads the route and revision from `Snapshot` using the one reference it obtained. Those component reads follow the volatile read in the request's program order.
6. `Snapshot` returns the matching values. Happens-before is transitive: the constructor writes are ordered before the component reads through the volatile write and read.

*Synchronization order* is a total order over an execution's synchronization actions, consistent with each thread's program order for those actions. A volatile read sees the most recent write to that field preceding it in this order. The diagram shows one possible ordering. If the read instead precedes the replacement write, the request gets the previous reference. There is no retry loop and nothing tells the request to switch versions partway through its work.

The *synchronizes-with* relation is how particular pairs of cross-thread actions supply happens-before edges. The volatile write and read above are one example. The full argument also uses program order on both sides of that edge. Without those links, “the field is volatile” tells you too little about the payload. For example, the volatile write cannot publish a mutation performed **after** that write, and a volatile read does not help if you already read the payload **before** it.

### What the compiler and runtime do

At compile time, `javac` records the field's `ACC_VOLATILE` flag in `RouteSettings$SnapshotSettings.class`. The instance-field accesses still use the bytecode instructions `getfield` and `putfield`. There is no separate volatile field-read opcode and no Java method call to fetch a newer value from another thread.

The JVM resolves the instruction's symbolic field reference to a field and uses that field's metadata to determine whether the access is volatile. Resolution may happen when the class is linked or be deferred until the reference is used. When you construct `SnapshotSettings` at run time, its field initializer constructs the revision `1` object and the constructor stores its reference. Every later `reload` constructs a different object and stores a different reference in the same field. There is no queue of past revisions attached to the field; an older snapshot remains available to a request only because the request still has a reference to it.

The interpreter and just-in-time compiler must both implement the volatile ordering required by Java. On a particular processor, the JVM can use instruction ordering guarantees already provided by the hardware, or it can emit additional ordering instructions where needed. A *memory barrier* is an ordering constraint on memory operations; it is not a request to copy every object from one core's cache to another. The mechanism depends on the JVM and processor. Your program's proof depends on neither.

With ordinary accesses, the JVM has more freedom to reorder or eliminate operations as long as it preserves the behavior Java requires. In particular, polling an ordinary field does not require a fresh read on every iteration of a loop. A thread can also continue to use a value it read earlier. Trying to explain all such behavior as a stale hardware cache misses the compiler's role and leads to fixes that do not establish ordering.

### Startup and termination are publication boundaries too

A thread created with `Thread.ofPlatform().unstarted(...)` is a *platform thread*, a Java thread backed by an operating-system thread when it runs. Building it creates an unstarted Java `Thread` with a task; it does not run that task. `Thread.start()` makes the thread eligible to run independently. The worker might finish before the caller gets to its next statement, or it might not get scheduled for a while.

```java
package com.example.concurrency;

public final class RouteHandoff {
    private String candidate;
    private String accepted;

    public String check(String route) throws InterruptedException {
        candidate = route;
        Thread checker = Thread.ofPlatform().name("route-checker")
                .unstarted(this::inspect);

        checker.start(); // Publishes actions before start to the worker.
        checker.join();  // A successful return observes worker termination.
        return accepted;
    }

    private void inspect() {
        String observed = candidate;
        accepted = observed.startsWith("https://") ? observed : "rejected";
    }

    public static void main(String[] args) throws InterruptedException {
        System.out.println(new RouteHandoff().check("https://primary.example"));
    }
}
```

The call to `start()` happens-before the worker's actions, so `inspect()` may read the ordinary field `candidate` after the caller writes it. All actions of the worker happen-before another thread successfully returns from joining it. The worker's write to `accepted` therefore happens-before the caller's read after `join()`. The program prints `https://primary.example` without either field being volatile.

The example assumes one call at a time per `RouteHandoff` instance and a non-null input. Two concurrent calls on one instance would share `candidate` and `accepted`, and each caller joining its own checker would not order it against the other caller. The lifecycle edges cover specific actions on specific threads. They do not make the entire object safe for concurrent callers.

Calling `checker.run()` directly is not a cheaper way to start it: the task runs on the calling thread instead. Also, `join()` reports termination, not task success. If a worker dies from an uncaught exception, joining it does not rethrow that exception in the caller. Use this example to understand the ordering, not as a recommendation to start and join a platform thread for each request.

### See It Yourself

Save the settings example as `RouteSettings.java`, then inspect the field flags and bytecode with Java 25:

```bash
javac --release 25 -d out RouteSettings.java
javap -classpath out -p -v 'com.example.concurrency.RouteSettings$SnapshotSettings'
```

Find `ACC_VOLATILE` on `snapshot`, `putfield` in `reload`, and `getfield` in `current`. Inspect `RouteSettings$PlainSettings` the same way and compare the field flags. The bytecode shows which field carries the ordering guarantee. It does not show the final native instructions used by a particular JVM.

Save and run the handoff example separately. To observe the call order, set a breakpoint in `RouteHandoff.inspect()` and another on `return accepted;`. The worker executes `inspect()` on `route-checker`, and the return statement cannot execute before the worker terminates. A debugger can change timing; these breakpoints illustrate the lifecycle, not the absence of races in other programs.

```bash
javac --release 25 -d out RouteHandoff.java
java -cp out com.example.concurrency.RouteHandoff
```

**Key points**
- Program order plus a cross-thread edge gives an end-to-end visibility guarantee.
- A volatile field is identified by class metadata, even though it uses ordinary field opcodes.
- `start()` orders work into a thread; successful `join()` orders completed work back out.

## Design for Production Load

Versioned snapshots solve one problem: readers need a coherent view without waiting for each other. They do not decide who wins if several writers calculate replacements concurrently. Suppose two reloads both read revision `1`, each computes revision `2`, and each publishes a different route. Each publication is individually sound, but the last write replaces the first and the revision no longer distinguishes the two updates.

An *invariant* is a condition that must stay true across operations. Here the invariant is that each successful update increments the revision exactly once. The read of the old snapshot, the calculation of the next revision, and publication of the replacement need to be one operation with respect to other writers. A *monitor* is the lock associated with a Java object; `synchronized` makes a thread acquire and release that lock around a block of code.

```mermaid
flowchart LR
    A["Prepared route"] --> B["Writer monitor"]
    B --> C["Read current snapshot"]
    C --> D["Build next revision"]
    D --> E["Publish snapshot"]
    E --> F["Release monitor"]
    E --> G["Request capture"]
    G --> H["Use captured version"]
```
1. `Prepared route` is the result of any parsing or validation that does not depend on current state. The writer brings that value to `Writer monitor`, so it does not hold the monitor during unrelated work.
2. Once inside `Writer monitor`, the writer performs `Read current snapshot`. Another writer using the same monitor cannot perform its update concurrently.
3. `Read current snapshot` feeds `Build next revision`, which combines the prepared route with a revision derived from the current one.
4. `Build next revision` produces the complete object used by `Publish snapshot`, a volatile write.
5. After `Publish snapshot`, `Release monitor` lets another writer enter and derive its revision from the updated state.
6. `Request capture` reads the volatile field without acquiring `Writer monitor`. It can see the replacement as soon as its read follows publication; it need not wait for `Release monitor`.
7. `Use captured version` uses that one reference for the rest of the request, even if another update is published meanwhile.

```java
package com.example.concurrency;

public final class RevisionedRouteSettings {
    private final Object writerMonitor = new Object();
    private volatile RouteSettings.Snapshot snapshot =
            new RouteSettings.Snapshot("primary", 1);

    public void reload(String nextRoute) {
        synchronized (writerMonitor) { // Serialize the whole revision update.
            int nextRevision = Math.incrementExact(snapshot.revision());
            snapshot = new RouteSettings.Snapshot(nextRoute, nextRevision);
        }
    }

    public RouteSettings.Snapshot current() {
        return snapshot;
    }
}
```

`Math.incrementExact` fails on overflow instead of silently wrapping the revision, and an overflow leaves the current snapshot unchanged. If the service needs an externally assigned revision, compare the incoming revision against the current one inside the same writer boundary. The code above orders successful publications; it does not stop an older input that was slow to prepare from being published after a newer one.

Holding a monitor for a short calculation is a different cost from holding it during a network call. If validation waits on a remote service while holding the monitor, reloads pile up behind it, even though some of them might have finished quickly. Move independent work outside the monitor and recheck anything that depends on current state once inside. If the entire operation must serialize and spends most of its time waiting, measure the queue and bound how many reloads you accept rather than assuming the lock is your only problem.

Readers pay for a volatile read and keep their chosen object alive for as long as they use it. Writers allocate replacements. For a large configuration updated frequently, the cost of rebuilding it and the memory retained by slow readers can matter more than the field access itself. Swap a snapshot when the read path needs a coherent, reusable view. If updates are frequent and readers need only a small independent value, copying the entire state can be the wrong trade-off.

The call site can still discard the consistency guarantee by reading the field twice. This example returns a description that may never have been published in `mixedDescription`, even though `RevisionedRouteSettings` publishes each version correctly.

```java
package com.example.concurrency;

public final class RouteDescriptions {
    private final RevisionedRouteSettings settings;

    public RouteDescriptions(RevisionedRouteSettings settings) {
        this.settings = settings;
    }

    public String mixedDescription() {
        String route = settings.current().route();
        int revision = settings.current().revision(); // Can capture a new version.
        return route + " @" + revision;
    }

    public String coherentDescription() {
        RouteSettings.Snapshot captured = settings.current(); // Read once.
        return captured.route() + " @" + captured.revision();
    }
}
```

When reviewing an incident, look at where the reference was captured, not just where the field was declared. Include the route and revision from the same capture in logs. If you log them from separate reads, the diagnostic can report an invented pairing even when the service used a coherent one.

**Key points**
- Safe publication does not serialize competing updates.
- Keep expensive independent work outside the writer's critical section.
- Capture one reference per operation, including when you log its result.

## What the Java Memory Model Is NOT

```mermaid
flowchart TD
    A["Shared-state claim"] --> B["Timer elapsed"]
    A --> C["Volatile field"]
    A --> D["Final reference"]
    B --> E["No ordering edge"]
    C --> F["No compound update"]
    D --> G["No deep immutability"]
```
1. `Shared-state claim` is a proposed reason why a reader or writer is safe. The three branches test three common reasons.
2. `Timer elapsed` leads to `No ordering edge`: waiting for time to pass does not connect the producer's write to the consumer's read.
3. `Volatile field` leads to `No compound update`: ordering a field access does not combine a read, calculation, and write into one action.
4. `Final reference` leads to `No deep immutability`: preventing reassignment of a field does not prevent mutation of the object it points to.

### Not a timing guarantee

A caller that invokes `Thread.sleep` and then checks a plain flag has no happens-before edge from an update to the flag. Sleeping for a longer interval does not repair the visibility problem or guarantee the writer got CPU time. A loop testing the flag without synchronization is not a completion signal either. Use a completion operation appropriate to the task; for the dedicated worker in `RouteHandoff`, that is a successful `join()`.

The example below puts the two alternatives side by side. The first result may be either `true` or `false`. The second is `true` if `waitForCompletion()` returns normally.

```java
package com.example.concurrency;

public final class CompletionChecks {
    private boolean finished;

    public static boolean guessAfterDelay() throws InterruptedException {
        CompletionChecks check = new CompletionChecks();
        Thread.ofPlatform().start(() -> check.finished = true);
        Thread.sleep(50); // Elapsed time does not publish finished.
        return check.finished;
    }

    public static boolean waitForCompletion() throws InterruptedException {
        CompletionChecks check = new CompletionChecks();
        Thread worker = Thread.ofPlatform().start(() -> check.finished = true);
        worker.join(); // Termination orders the worker's write before this read.
        return check.finished;
    }
}
```

A volatile flag could make the write observable to a reader that polls, but it would not guarantee when that write occurs. Polling also spends CPU or adds delay, depending on how you wait. Do not introduce it where a completion API already provides both waiting and ordering.

### Not a compound operation

A volatile counter can still lose updates. `requests++` reads the old value, adds one, and writes the result. Two threads may both read `7` and both write `8`. Both writes obey the volatile rules, but the final count is one short. Use an atomic read-modify-write operation when a single value is the whole invariant.

```java
package com.example.concurrency;

import java.util.concurrent.atomic.AtomicInteger;

public final class RequestCounts {
    private volatile int brokenCount;
    private final AtomicInteger count = new AtomicInteger();

    public void recordBroken() {
        brokenCount++; // Separate read and write permit a lost update.
    }

    public int record() {
        return count.incrementAndGet(); // One atomic read-modify-write.
    }
}
```

The atomic increment fixes the update to one counter. It does not make a counter and a separate route field change together. Also, every increment still targets shared state; with many cores and a high update rate, that location can become a point of contention. First decide whether you need an exact value after every update, then choose a design that pays for that guarantee only where it matters.

### Not deep immutability

A `final` reference field cannot be reassigned after initialization, but callers can still mutate a list that the field refers to. Java's final-field rules give special initialization guarantees for properly constructed objects: a constructor must not let `this` escape before construction finishes if you intend to rely on those guarantees. Those rules are not a protocol for later list mutations, and they do not tell readers when a new snapshot is available.

```java
package com.example.concurrency;

import java.util.List;

public final class RouteCatalogs {
    private RouteCatalogs() {
    }

    public record AliasedCatalog(List<String> routes) {
        // The constructor retains the caller's list.
    }

    public record SnapshotCatalog(List<String> routes) {
        public SnapshotCatalog {
            routes = List.copyOf(routes); // Keep an unmodifiable snapshot.
        }
    }
}
```

`List.copyOf` captures the list's contents in an unmodifiable list. Because the elements here are `String` objects, there is no mutable element state to copy. With mutable elements, you would need to copy or transform those as well. Also, the caller must not modify an ordinary input list concurrently while you copy it unless the input has its own rules permitting that operation. Copying is not synchronization.

**Key points**
- Sleeping and observing completion are different operations.
- Volatile visibility does not prevent lost read-modify-write updates.
- A final reference can still point to shared mutable state.

## Putting It All Together

For the route service, first write down the guarantee: every request chooses a route and a revision from one published configuration. A request already holding an old version may finish with it. Successful reloads must get distinct, increasing revisions. These statements decide the design before you pick a keyword.

```mermaid
flowchart TD
    A["Service startup"] --> B["Start request worker"]
    B --> C["Capture snapshot"]
    D["Reload writer"] --> E["Publish next snapshot"]
    E --> C
    C --> F["Report route and revision"]
    F --> G["Worker terminates"]
    G --> H["Owner's join returns normally"]
```
1. `Service startup` constructs the holder and initializes the first snapshot before `Start request worker`. Thread startup orders that initialization before actions in the worker.
2. `Start request worker` allows the worker to reach `Capture snapshot`, where it reads the volatile reference once.
3. Independently, `Reload writer` prepares and performs `Publish next snapshot`, assigning the next revision under the writer monitor and publishing the reference through the volatile field.
4. The arrow from `Publish next snapshot` to `Capture snapshot` shows the ordering when publication comes first. If capture comes first, the worker keeps the initial version instead.
5. `Capture snapshot` supplies both values to `Report route and revision`; reporting needs no second read of the holder.
6. After reporting, `Worker terminates`. The owner may already be waiting in `join()`. `Owner's join returns normally` follows termination and orders the worker's actions before the owner's subsequent actions.

Here is a small program that runs the two paths. It intentionally does not use a delay to force a particular order.

```java
package com.example.concurrency;

public final class RoutingExample {
    private final RevisionedRouteSettings settings;

    public RoutingExample(RevisionedRouteSettings settings) {
        this.settings = settings;
    }

    public void reportRequestRoute() {
        RouteSettings.Snapshot captured = settings.current(); // One request view.
        System.out.println(captured.route() + " @" + captured.revision());
    }

    public static void main(String[] args) throws InterruptedException {
        RevisionedRouteSettings settings = new RevisionedRouteSettings();
        RoutingExample example = new RoutingExample(settings);
        Thread request = Thread.ofPlatform().name("example-request")
                .unstarted(example::reportRequestRoute);

        request.start();
        settings.reload("secondary");
        request.join();
    }
}
```

Compile it with the two settings classes. The code may print `primary @1` or `secondary @2`. It cannot print `primary @2` or `secondary @1`: the request has one captured reference and never fetches a second version. Repeated runs might all produce the same line. That does not make the other legal outcome impossible.

```bash
javac --release 25 -d out \
  RouteSettings.java RevisionedRouteSettings.java RoutingExample.java
java -cp out com.example.concurrency.RoutingExample
```

In a real service, request workers normally come from the server rather than from `main`. Reuse the reasoning, not the thread creation pattern: the holder has to reach the server's workers through safe publication, replacements have to cross a known ordering boundary, and each request has to keep one view. If your requirement changes to “do not serve after an old route is revoked,” revisit the design. A cached snapshot is intentionally not a revocation mechanism.

When reviewing shared state, identify the writer, the reader, and the data that has to travel together. Trace from the write through a named ordering rule to the read. Then ask how the operation behaves if the writer stalls, two writers overlap, or a reader holds its result longer than expected. That review checks both the memory-model proof and the production cost.

**Key points**
- State the consistency guarantee before choosing a concurrency mechanism.
- Trace each shared handoff from write to ordering edge to read.
- Test allowed outcomes, but prove forbidden outcomes from the ordering rules.
