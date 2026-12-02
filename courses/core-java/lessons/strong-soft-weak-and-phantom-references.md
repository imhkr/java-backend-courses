# Strong, Soft, Weak and Phantom References

A Java service renders invoice previews. To avoid rendering the same invoice twice, it saves each finished preview in a map. The first load test looks good: repeat requests are fast. During a longer test, the map keeps growing even after every request that used those previews has finished.

The garbage collector, or GC, reclaims heap memory occupied by objects the application can no longer reach. But the service still owns the map, and the map still owns every preview. The GC cannot infer from an invoice’s age that the service is done with it.

The team gives previews an explicit size limit. It also finds a different problem: a diagnostics registry keeps completed request objects alive just to attach a timing record. That registry needs to find a record while a request is alive, but it should not be the reason the request stays alive.

Those problems call for different decisions. The preview cache should decide what to keep. The diagnostics registry should let go when the rest of the application lets go. If the service also needs a notification after an object can no longer be used, it needs a way to receive that notification without getting the object back.

**Strong, soft, weak and phantom references describe how an object can be reached, what the garbage collector may do with it, and whether application code can still retrieve it.**

## Start With Ownership

An ordinary Java reference, such as an object field or a map value, is a *strong reference*. Follow strong references from a live starting point and you get a set of objects the GC must preserve. Those starting points are called *GC roots*. Examples include live references in thread execution state and references held by the JVM on behalf of native code. A static field of a live class can also keep its contents reachable.

Think in paths, not declarations. A preview can be the target of a `WeakReference` and still be strongly reachable through a map. The weak link changes only that one route to the preview; it does not change the other routes.

```mermaid
flowchart LR
    ROOT["Live service"] -->|strong| CACHE["Preview map"]
    CACHE -->|strong| PREVIEW["Invoice preview"]
    ROOT -->|strong| WATCH["WeakReference"]
    WATCH -->|weak| PREVIEW
```
1. `Live service` holds `Preview map` through an ordinary field, so the map stays reachable while the service needs it.
2. `Preview map` holds `Invoice preview` as a strong value. That path is enough to keep the preview alive.
3. `Live service` also holds `WeakReference` strongly. The wrapper itself stays alive.
4. `WeakReference` has a weak link to `Invoice preview`. This link does not cancel the strong path through `Preview map`.

The target of a reference wrapper is its *referent*. The JDK provides `SoftReference`, `WeakReference` and `PhantomReference` in `java.lang.ref`. The wrapper is an ordinary Java object; what makes it special is how the GC treats its link to the referent.

| Reachability | What it means | What your code can observe |
|---|---|---|
| Strong | An ordinary strong path from a live starting point reaches the object. | You can use the object normally. |
| Soft | There is no strong path, but the object is reachable through a soft reference. | `SoftReference.get()` can return the object until the reference is cleared. |
| Weak | The object is neither strongly nor softly reachable, but it is reachable through a weak reference. | `WeakReference.get()` can return the object until the GC determines it is weakly reachable and clears the reference. |
| Phantom | The object is no longer strongly, softly or weakly reachable; it has been finalized if applicable, and a phantom reference refers to it. | `PhantomReference.get()` always returns `null`. A queue can deliver the wrapper as a notification. |

*Clearing* breaks the wrapper’s link to its referent. Clearing does not remove the wrapper from your map, shrink that map, or run your cleanup code. A `ReferenceQueue` receives eligible registered wrappers after reference processing. Inserting a wrapper into that queue is called *enqueueing*. A queue delivers wrappers, never referents.

Soft reachability gives the GC discretion. Java specifies that soft references to softly reachable objects are cleared before the JVM throws `OutOfMemoryError`, but this is not a cache size limit or a promise about when any particular entry will disappear. Weak reachability is stricter: when the GC determines that an object is weakly reachable, it clears the weak references to it. That is still a rule about what happens *when the collector makes the determination*, not a deadline measured from the last use.

**Key points**
- A strong path wins even when the same object is also the target of a weak or soft reference.
- A reference wrapper and its referent have separate lifetimes.
- Clearing a reference, enqueueing its wrapper and removing your map entry are separate events.

## Read Once, Then Use the Object

If a weak or soft referent is available, `get()` returns an ordinary strong reference. Read it once and keep that result in a local variable for the work that needs it. The important move is not adding a null check; it is checking and using the *same result*.

```mermaid
flowchart LR
    REQUEST["Preview request"] --> READ["Read get once"]
    READ -->|object| HIT["Use local preview"]
    READ -->|null| MISS["Render on miss"]
```
1. `Preview request` starts by asking whether a previously rendered preview can still be used.
2. `Read get once` takes one reading from the wrapper, so the decision and the subsequent use agree.
3. If that reading yields an object, `Use local preview` works from the strong reference already returned.
4. If the reading yields `null`, `Render on miss` reconstructs the preview instead of assuming it will become available again.

The following version checks the first reading and uses the second. Even if the first reading returned a preview, the program discards that result before the second call. The collector can clear the weak reference in between. This race does not require a second application thread.

```java
package com.example.references;

import java.lang.ref.WeakReference;

public final class DoubleReadPreview {

    public int sizeOrZero(WeakReference<byte[]> cached) {
        if (cached.get() != null) {
            return cached.get().length; // The second read can return null.
        }
        return 0;
    }
}
```

Keep the returned array in a local variable. The local value is enough to keep the array available through the read of its length. Returning zero here is only a compact demonstration; in a real cache, a miss and an empty result may mean different things.

```java
package com.example.references;

import java.lang.ref.WeakReference;

public final class SingleReadPreview {

    public int sizeOrZero(WeakReference<byte[]> cached) {
        byte[] preview = cached.get(); // Check and use this one result.
        return preview == null ? 0 : preview.length;
    }
}
```

A soft reference has the same read-once rule. The following class shows a single, opportunistic slot: the caller can reuse an available value, but must be able to render again at any time. Synchronization serializes callers of this one slot; it does not prevent the GC from clearing a soft reference. The class holds the slot lock during rendering, so a slow renderer also makes other callers of this slot wait. That trade-off is visible here, not hidden by the reference type.

```java
package com.example.references;

import java.lang.ref.SoftReference;
import java.util.Objects;
import java.util.function.Supplier;

public final class OpportunisticPreview {

    private final Supplier<String> renderer;
    private SoftReference<String> cached = new SoftReference<>(null);

    public OpportunisticPreview(Supplier<String> renderer) {
        this.renderer = Objects.requireNonNull(renderer);
    }

    public synchronized String preview() {
        String result = cached.get();
        if (result == null) {
            result = Objects.requireNonNull(renderer.get());
            cached = new SoftReference<>(result); // Reuse is optional.
        }
        return result;
    }
}
```

The `Supplier` is application code stored strongly by `OpportunisticPreview`. If that supplier closes over the exact string it returns, the supplier itself may keep the string alive. A capture is another ordinary strong path. The reference type on the cache slot does not change it.

**Key points**
- Read `get()` once, then check and use the returned value.
- A lock between application threads does not stop reference processing by the GC.
- Use soft or weak values only when the caller can handle a miss at any time.

## Under the Hood

Consider `new WeakReference<>(request, queue)`, where `queue` is a `ReferenceQueue<Request>` and the registry stores the resulting wrapper. During HotSpot startup, initialization of `java.lang.ref.Reference` starts the daemon `Reference Handler` thread for the Java-side handoff. The collector’s reference-processing machinery is separate. That is shared JVM infrastructure, not a new thread or task for each wrapper.

At run time, `WeakReference` construction sets the referent and associates the wrapper with the supplied queue. Construction does **not** put it on the queue. The registry holds the wrapper through an ordinary strong reference. The GC treats the wrapper’s referent field specially instead of following it as an ordinary strong field. Other application fields in a subclass of `WeakReference` are not weakened.

This trace shows the normal collector-driven path in HotSpot. A *pending list* is the JVM’s handoff for references that have been processed and still need delivery. It is separate from the public `ReferenceQueue` that a registry reads.

```mermaid
sequenceDiagram
    participant REG as Registry
    participant REF as WeakReference
    participant GC as GC
    participant PENDING as JVM pending list
    participant HAND as Reference Handler
    participant QUE as ReferenceQueue
    REG->>REF: Create and retain wrapper
    GC->>REF: Discover wrapper and clear its referent link if the target is weakly reachable
    GC->>PENDING: Publish cleared wrapper
    HAND->>PENDING: Take pending wrapper
    HAND->>QUE: Enqueue wrapper
    Note over REG,QUE: The registry can also poll before enqueueing
    REG->>QUE: Poll for wrapper
    QUE-->>REG: Return a wrapper or null
    opt A wrapper was returned
        REG->>REG: Remove matching entry
    end
```
1. `Registry` creates and retains `WeakReference`. The wrapper remembers the referent and the destination queue; retaining it makes later delivery possible.
2. `GC` discovers `WeakReference` while tracing and clears its referent once it determines the target is weakly reachable. The special link does not make the target strongly reachable.
3. `GC` publishes the cleared wrapper to the pending handoff for `Reference Handler`. This separates deciding reachability from delivering a reference to Java code.
4. `Reference Handler` takes pending work and enqueues the wrapper in `ReferenceQueue`. It does not call the registry or run the registry’s removal code.
5. `Registry` calls `poll()` on `ReferenceQueue` from an application thread, choosing when it is ready to process notifications. It can poll before or after the handler enqueues the wrapper.
6. `ReferenceQueue` returns the wrapper if one is ready. It returns `null` if it is empty at that instant, not as a promise that no notification is in flight.
7. If `poll()` returns a wrapper, `Registry` removes the matching entry from its own storage. If it returns `null`, the registry removes nothing.

### What the Collector Decides

Tracing is the process of following references from GC roots to determine what is reachable. What counts as a live local is decided at execution time: compiled code tells HotSpot which locations contain live object references at points where the runtime needs this information. A local variable does not necessarily keep an object alive until its closing brace. If its last required use has passed, the collector may be able to treat the object as no longer reachable through that local.

A discovered reference is not automatically a cleared reference. The collector still has to account for the other paths to the referent. HotSpot collectors such as G1 use `ReferenceProcessor` to coordinate this work with discovered-reference lists organized by reference kind. ZGC uses its own reference processor. A soft referent that the collector elects to retain can reach other objects as well. Weak processing cannot just ignore that path and clear a weak reference to one of those objects.

The exact scheduling depends on the collector and the collection cycle. Do not infer from the diagram that all reference processing happens on one GC thread or that it always occurs in one stop-the-world pause. The order that matters to application code is the order of effects: for a collector-cleared reference registered with a queue, clearing happens before or at enqueueing, and your code removes registry state only after it receives the wrapper.

For a phantom reference, the collector makes a different reachability decision, but queue delivery still gives you the wrapper, not the target. A phantom notification is not a report that the collector has already reused the target’s heap space. `get()` cannot bring the object back, and there is no callback on the target. If you need to act on the notification, put the information you need somewhere other than in the target itself.

### Two Ways to Consume the Queue

`ReferenceQueue.poll()` returns immediately. It works well when a registry already has an operation that can do a little housekeeping, such as registering an entry. No application thread is dedicated to waiting, but an idle registry can retain queued wrappers and their metadata until the next drain.

`ReferenceQueue.remove()` waits for an entry and is interruptible. It works when notifications must be handled even while the registry is idle. That design needs an application worker with a clear start and stop policy. The JVM’s `Reference Handler` delivers the wrapper; your worker still owns the cost and failure handling of whatever it does next.

### See It Yourself

This probe keeps a weak wrapper and registers it with a queue, then drops the strong application reference to its referent. `reachabilityFence()` guarantees that the referent stays strongly reachable through the fence call. The probe prints observations rather than asserting a collection schedule.

```java
package com.example.references;

import java.lang.ref.Reference;
import java.lang.ref.ReferenceQueue;
import java.lang.ref.WeakReference;

public final class WeakReferenceProbe {

    public static void main(String[] args) throws InterruptedException {
        ReferenceQueue<byte[]> queue = new ReferenceQueue<>();
        byte[] preview = new byte[256 * 1024];
        WeakReference<byte[]> observed = new WeakReference<>(preview, queue);

        System.out.println("Before release, cleared: " + observed.refersTo(null));
        Reference.reachabilityFence(preview);
        preview = null;

        System.gc(); // Request a collection; this does not guarantee delivery.
        Reference<? extends byte[]> notification = queue.remove(1_000);

        System.out.println("Received wrapper: " + (notification == observed));
        System.out.println("After wait, cleared: " + observed.refersTo(null));
    }
}
```

Save the probe as `WeakReferenceProbe.java` and run it with the Java 25 source launcher:

```bash
java -Xlog:gc+ref=debug WeakReferenceProbe.java
```

The log shows reference-processing activity at the collection level, not the identity of each referent. To follow a particular delivery in a debugger, break in `java.lang.ref.ReferenceQueue.enqueue` and inspect the calling thread. The probe can report a cleared reference without having received its wrapper before the one-second wait elapsed. `refersTo(null)` checks whether the wrapper has been cleared without obtaining a strong reference to a live referent as `get()` would.

**Key points**
- The collector decides reachability; the `Reference Handler` delivers pending wrappers.
- A registered wrapper must itself remain reachable for dependable notification.
- A cleared reference may not yet be visible on its queue.
- A local variable’s lexical scope is not a guarantee of GC liveness.

## Keep Cleanup Costs Predictable

Start with the requirement, not the reference class. An invoice preview cache needs a retention policy the service can reason about. A weak-key registry is a better fit for metadata whose lifetime should follow its key. A phantom tracker fits a notification about lost reachability, provided there is independent state to act on and delayed delivery is acceptable.

```mermaid
flowchart TD
    GOAL["Retention requirement"] -->|bounded reuse| CACHE["Explicitly bounded cache"]
    GOAL -->|key lifetime| WEAK["Weak-key registry"]
    GOAL -->|reachability notification| PHANTOM["Phantom tracker"]
    GOAL -->|release before return| CLOSE["Explicit close"]
```
1. `Retention requirement` starts with the condition your application actually needs to enforce.
2. For bounded reuse, `Explicitly bounded cache` limits retention by an application-chosen count or weight rather than waiting for memory pressure.
3. For key lifetime, `Weak-key registry` lets an entry become removable when nothing else keeps its key alive.
4. For a notification about lost reachability, `Phantom tracker` processes a wrapper carrying detached metadata, not the target.
5. For release before return, `Explicit close` ties resource release to control flow rather than collector timing.

### A Weak Key Does Not Weaken a Value

`WeakHashMap` uses weak references for keys but ordinary strong references for values. Its key comparison follows `equals()` and `hashCode()`, so it is not automatically an identity map. The empty `Request` classes below inherit identity-based equality from `Object`, which suits metadata attached to a particular request instance.

Here the value holds the key. That creates a route from the live map to the value and back to the request, so the request remains strongly reachable despite the weak key. The map’s cleanup has nothing to remove on account of key collection.

```java
package com.example.references;

import java.util.Map;
import java.util.WeakHashMap;

public final class RetainingRequestTimings {

    public static final class Request {}

    private record Timing(Request request, long elapsedNanos) {}

    private final Map<Request, Timing> timings = new WeakHashMap<>();

    public synchronized void record(Request request, long elapsedNanos) {
        timings.put(request, new Timing(request, elapsedNanos)); // Value retains key.
    }
}
```

Keep only metadata that does not lead back to the key. That includes indirect paths: a value with a lambda that captures the request has the same problem. `WeakHashMap` drains its internal reference queue during map operations, so an idle map can still hold metadata for already-cleared keys. The synchronized methods protect concurrent application access to this map; they do not make entries stay present between calls.

```java
package com.example.references;

import java.util.Map;
import java.util.OptionalLong;
import java.util.WeakHashMap;

public final class WeakRequestTimings {

    public static final class Request {}

    private final Map<Request, Long> timings = new WeakHashMap<>();

    public synchronized void record(Request request, long elapsedNanos) {
        timings.put(request, elapsedNanos); // Value contains no route to the key.
    }

    public synchronized OptionalLong elapsed(Request request) {
        Long elapsedNanos = timings.get(request);
        return elapsedNanos == null
                ? OptionalLong.empty()
                : OptionalLong.of(elapsedNanos);
    }
}
```

### Keep Phantom State Separate

This tracker reports invoice-preview objects that became phantom reachable. It retains each wrapper in a map and stores only the preview ID, boxed as a `Long`, as detached metadata. `track()` takes the actual preview object, but neither the map value nor a callback captures it. The fence keeps the preview alive through registration, including the map insertion.

```java
package com.example.references;

import java.lang.ref.PhantomReference;
import java.lang.ref.Reference;
import java.lang.ref.ReferenceQueue;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

public final class PreviewLifetimeTracker {

    private final ReferenceQueue<Object> queue = new ReferenceQueue<>();
    private final Map<PhantomReference<Object>, Long> registrations =
            new HashMap<>();

    public synchronized void track(Object preview, long previewId) {
        Objects.requireNonNull(preview);
        registrations.put(new PhantomReference<>(preview, queue), previewId);
        Reference.reachabilityFence(preview); // Keep it live through registration.
    }

    public synchronized List<Long> drain() {
        List<Long> releasedIds = new ArrayList<>();
        Reference<?> notification;
        while ((notification = queue.poll()) != null) {
            Long previewId = registrations.remove(notification);
            if (previewId != null) {
                releasedIds.add(previewId);
            }
        }
        return releasedIds;
    }
}
```

There is a real cost per tracked object: a phantom wrapper, a map entry and, in this example, a boxed ID. If a service creates wrappers faster than it drains them, the backlog holds metadata even after the previews stop being usable. If it drains everything on a request thread, one request can inherit a large batch of housekeeping. The example favors clarity; in a hot path, limit work per drain or run it on a managed worker and monitor the backlog. Because the method returns IDs, callers can do any expensive reporting outside the tracker’s lock.

**Key points**
- A strong path from a weak-key map’s value to its key defeats key collection.
- Keep phantom wrappers reachable, and keep their metadata independent of the referent.
- Budget for wrapper allocation, metadata retention and queue-drain work.

## What Reference Strength Is NOT

```mermaid
flowchart LR
    SIGNAL["GC reachability signal"] -->|does not set| BUDGET["Cache budget"]
    SIGNAL -->|does not schedule| DEADLINE["Release deadline"]
    SIGNAL -->|does not publish| DATA["Application data"]
```
1. `GC reachability signal` tells you what the collector has determined about access to an object, not what the application wants to happen next.
2. It does not set `Cache budget`. Size, weight and eviction policy belong to the cache.
3. It does not schedule `Release deadline`. A release that must happen before a method returns needs explicit control flow.
4. It does not publish `Application data` safely to other threads. The registry still needs to synchronize access to its own mutable state.

### Not a Cache Budget

A `Map<Long, SoftReference<byte[]>>` can lose the byte arrays while retaining every invoice ID, map entry and reference wrapper. Until the application removes stale entries, the map still grows. Under memory pressure, requests may also lose many reusable previews over a short period. Those misses move work back onto the render path just when the service is already busy. Pick a size or weight limit and decide how to handle concurrent requests for the same missing preview. A reference strength makes neither decision.

### Not a Resource Release Deadline

A file descriptor is an operating-system resource, not ordinary heap memory. The JVM might have plenty of heap while the process runs short of file descriptors. Waiting for a phantom notification to close a file ties release to the wrong trigger. Use `AutoCloseable` and try-with-resources when you own a resource and can name the boundary at which to release it. A `Cleaner`, the JDK facility that runs a detached cleaning action after phantom reachability, can be a fallback, not a deadline.

```java
package com.example.references;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;

public final class PreviewHeaderReader {

    public byte[] readHeader(Path previewFile) throws IOException {
        try (InputStream input = Files.newInputStream(previewFile)) {
            return input.readNBytes(64); // Close on normal return or read failure.
        }
    }
}
```

### Not a Thread-Safety Mechanism

A weak reference can return a mutable object. Holding that object strongly while you read it does not make a concurrent writer’s changes visible or make a compound update atomic. Use the same synchronization or immutable-data design you would use if the value came from a strong field. Likewise, a thread-safe queue does not make an adjacent `HashMap` safe for concurrent access; that is why `PreviewLifetimeTracker` uses the same lock for registration and removal.

**Key points**
- A collector decision cannot enforce a memory budget or an eviction schedule.
- Close owned resources explicitly; treat reachability-based cleanup as a fallback.
- Reference strength and thread safety solve different problems.

## Putting It All Together

For the invoice service, give previews a strong, bounded cache. Strong values make a cache hit depend on the eviction policy rather than on when the collector runs. Keep request timings in a weak-key map with detached values. Add a phantom tracker only if the service needs reachability notifications and can afford delivery delays and bookkeeping.

```mermaid
flowchart LR
    SERVICE["Invoice service"] -->|reuse previews| CACHE["Count-bounded preview cache"]
    SERVICE -->|attach timings| TIMING["Weak request timings"]
    SERVICE -->|observe lifetime| TRACK["Optional lifetime tracker"]
    SERVICE -->|read a file| FILE["Scoped file read"]
```
1. `Invoice service` chooses a lifetime policy for each responsibility instead of giving every stored object the same reference type.
2. `Count-bounded preview cache` keeps up to a configured number of previews and evicts the least recently accessed entry when an insertion exceeds that limit.
3. `Weak request timings` records diagnostics without making the map the owner of request objects.
4. `Optional lifetime tracker` consumes phantom notifications for diagnostics, not for correctness at the request boundary.
5. `Scoped file read` closes its input stream before the operation returns, independently of every GC decision.

Here is a small count-bounded cache for immutable preview strings. It uses a `LinkedHashMap` in access order, meaning a successful lookup moves that entry to the most-recently accessed position. The first entry is therefore the least recently accessed. Access order is mutable even on a hit, so both operations take the same lock.

```java
package com.example.references;

import java.util.LinkedHashMap;
import java.util.Objects;
import java.util.Optional;

public final class BoundedPreviewCache {

    private final int maxEntries;
    private final LinkedHashMap<Long, String> previews =
            new LinkedHashMap<>(16, 0.75f, true);

    public BoundedPreviewCache(int maxEntries) {
        if (maxEntries < 1) {
            throw new IllegalArgumentException("maxEntries must be positive");
        }
        this.maxEntries = maxEntries;
    }

    public synchronized Optional<String> find(long invoiceId) {
        return Optional.ofNullable(previews.get(invoiceId));
    }

    public synchronized void store(long invoiceId, String preview) {
        previews.put(invoiceId, Objects.requireNonNull(preview));
        if (previews.size() > maxEntries) {
            previews.pollFirstEntry(); // Evict the least recently accessed entry.
        }
    }
}
```

With a limit of two, store invoices `101` and `102`, look up `101`, then store `103`. Invoice `102` is evicted because the lookup made `101` more recent. This is a behavior you can test without requesting a collection. The limit counts entries, not bytes: if some previews are much larger than others, use a weight-based policy and define what weight represents. Also, `find()` and `store()` are separate operations. Concurrent misses can still render the same invoice more than once; if rendering is expensive, coordinate that work separately.

When a long-running service shows unexpected retention, draw the paths before changing a reference type. Ask who owns each object, which objects must survive, and what event should end their lifetime. A long-lived cache that keeps accumulating previews the service no longer needs has an ownership bug. A weak-key value that captures its key is a path bug. A queued wrapper that nobody drains is a cleanup bug. They look similar in a rising heap graph, but each needs a different fix.

**Key points**
- Use strong references for objects the application intentionally owns, and bound long-lived collections.
- Use weak references for associations that must not own their targets.
- Use soft references only for optional reuse and phantom references only for notifications.
- Verify eviction and explicit release without depending on GC timing.
