# Concurrent Collections

Your order service keeps a `HashMap` of request counts by merchant. One worker reads the count for `merchant-42`, adds one, and writes it back. A second worker does the same thing. In a test with one worker, fifty requests always produce a count of fifty.

In production, two worker threads read `19` at the same time. Each writes `20`. Two requests arrived, but the count increased by one. Replacing `HashMap` with `ConcurrentHashMap` protects the map itself, yet it does not fix that sequence of separate reads and writes.

The audit writer has a different problem. It sends events to a slow destination. A list shared with the request threads keeps growing when the destination falls behind. The service needs to decide what to do when it cannot accept another event, not just make adding an event safe.

The fix starts with two questions: What must happen as one operation? What should a caller do when another thread is already working, or when there is no room left? Those answers lead to a single map update for the counter and a queue with a fixed capacity for the writer.

**A concurrent collection is a collection designed for shared access by multiple threads, with documented guarantees about which operations take effect as a unit, when changes become visible, and what traversal can observe.**

## Choose the Operation Before the Collection

A **race condition** occurs when correctness depends on the order in which threads happen to run. The counter has a race because a thread can act on a count that another thread has already changed. An **atomic operation** takes effect as a unit with respect to competing operations covered by its guarantee. Here, you need to read, increment, and replace one merchant's count as one atomic operation.

A **key** identifies an entry in a map. In this example, the merchant ID is the key and the count is the value. `ConcurrentHashMap.merge` can insert an initial value for a missing key or combine a supplied value with an existing one. Either way, the update is atomic for that key. This is a narrower promise than making all merchant updates take effect together, and that narrower promise lets unrelated work proceed independently when it can.

Other requirements lead to other collections. A **snapshot** is a view fixed at a point in time. `CopyOnWriteArrayList` gives each iterator a snapshot of the list's references, which is useful when a notification dispatcher reads its listeners often and registrations rarely change. A **bounded queue** holds at most a configured number of elements. A `BlockingQueue` such as `ArrayBlockingQueue` can wait for a slot or an item, or let the caller attempt the operation without waiting for either.

```mermaid
flowchart TD
    Need["What must the operation guarantee?"]
    Need --> Key["Update one merchant count"]
    Need --> Handoff["Hand work to a writer"]
    Need --> Dispatch["Traverse a fixed listener list"]
    Key --> Map["ConcurrentHashMap.merge"]
    Handoff --> Queue["ArrayBlockingQueue.offer"]
    Dispatch --> List["CopyOnWriteArrayList iterator"]
```

1. Start at **What must the operation guarantee?** Identify the promise the application needs before choosing a collection.
2. For **Update one merchant count**, use **ConcurrentHashMap.merge** so two callers cannot base their updates on the same old value and overwrite each other.
3. For **Hand work to a writer**, use **ArrayBlockingQueue.offer** to attempt admission and get a definite answer if the queue has no free slot.
4. For **Traverse a fixed listener list**, use a **CopyOnWriteArrayList iterator** so changes to registrations do not change the iteration already in progress.

Start with ownership. If one thread owns a collection and other threads never access it, an ordinary collection is usually simpler. Shared access does not automatically call for a concurrent collection either: if every operation must preserve a rule spanning several collections, one lock around the whole rule is often clearer than several independently safe collections.

**Key points**
- Choose the collection by the operation that must be safe, not by the word “concurrent.”
- A guarantee for one key does not establish a rule across several keys.
- A snapshot iterator and a bounded handoff solve different problems from an atomic map update.

## Make the Counter Update Atomic

This implementation uses a concurrent map, but the two calls in `recordRequest` form a **read-modify-write sequence**: read the current value, derive a new one, then store it. The collection treats the calls as separate operations.

```java
package com.example.collections;

import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

public final class RacyMerchantCounts {
    private final ConcurrentMap<String, Long> counts = new ConcurrentHashMap<>();

    public long recordRequest(String merchantId) {
        long next = counts.getOrDefault(merchantId, 0L) + 1L;
        counts.put(merchantId, next); // A competing caller can have computed the same value.
        return next;
    }

    public long countFor(String merchantId) {
        return counts.getOrDefault(merchantId, 0L);
    }
}
```

```mermaid
sequenceDiagram
    participant First as Worker A
    participant Counts as Counts
    participant Second as Worker B
    First->>Counts: Read merchant-42
    Counts-->>First: 19
    Second->>Counts: Read merchant-42
    Counts-->>Second: 19
    First->>Counts: Put 20
    Second->>Counts: Put 20
```

1. **Worker A** reads `merchant-42` from **Counts** and receives `19`. The read places no restriction on what another thread can do next.
2. **Worker B** reads the same key from **Counts** before either write and also receives `19`.
3. **Worker A** adds one to its local value and puts `20` into **Counts**.
4. **Worker B** also puts `20` into **Counts**. Both calls completed, but one increment was lost.

Replace the sequence with `merge`. Its third argument is a **remapping function**: when a mapping exists, the map passes it the current value and the incoming value and uses the result as the replacement. `Long::sum` adds those values. When the key is absent, `merge` inserts the incoming value without calling the function.

```java
package com.example.collections;

import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

public final class MerchantCounts {
    private final ConcurrentMap<String, Long> counts = new ConcurrentHashMap<>();

    public long recordRequest(String merchantId) {
        return counts.merge(merchantId, 1L, Long::sum); // One atomic update for this key.
    }

    public long countFor(String merchantId) {
        return counts.getOrDefault(merchantId, 0L);
    }
}
```

If the stored count is `19`, two competing calls now advance it to `21`. One caller receives `20` and the other receives `21`. That is the result of each caller's update, not a promise that the value is still current when the caller uses it. The thread that receives `21` could even finish processing its response first.

Use `putIfAbsent` when you want to install a value only if nobody else has installed one. Use `computeIfAbsent` when you want the map to call a function to produce a missing value. These methods express who gets to install an entry; they do not make a mutable value safe after installation. They also do not make an entry permanent: if you remove it, a later call can create a new one.

`ConcurrentHashMap` does not accept `null` keys or values. That lets `get` return `null` to indicate absence. For `merge`, a remapping function that returns `null` removes the mapping; it does not store a null value. Keep functions passed to map updates short, and do not use them to update other mappings in the same map. For this counter, the function does nothing but add two numbers.

**Key points**
- Individually safe calls do not make a read-modify-write sequence atomic.
- Use `merge` for this per-key increment; keep its function short and free of other map updates.
- The value returned by an update describes that update, not the state at some later point.

## Under the Hood

The API tells you what you can rely on. The OpenJDK 25 implementation explains where time goes when many threads call the same operation. The details below describe that implementation, not a requirement that every Java implementation use the same internal structure.

When `MerchantCounts` is constructed, it creates a `ConcurrentHashMap`. The default constructor does not allocate the bucket array. On the first insertion, the thread performing the update can initialize the table, an array of references to `ConcurrentHashMap.Node` objects. Each node holds a key, its hash, a value, and a link to the next node. A **bin** is the group of entries reached from a slot in that array. Different keys can land in the same bin because an array has fewer slots than there are possible hash values.

Follow `recordRequest("merchant-42")` after the table is allocated. Assume the entry is already present in a bin represented by a linked list, the map is not growing, and no other writer interferes. This is the path you see on a routine increment after the first request for a merchant.

```mermaid
sequenceDiagram
    participant Worker as Worker
    participant Counts as MerchantCounts
    participant Map as CHM
    participant Head as Bin head
    participant Sum as Long
    Worker->>Counts: Record merchant-42
    Counts->>Map: merge with 1 and sum
    Map->>Head: Enter bin monitor
    Map->>Map: Validate head and find key
    Map->>Sum: Add old count and 1
    Sum-->>Map: New count
    Map->>Map: Store volatile value
    Map->>Head: Exit bin monitor
    Map-->>Counts: Return merged count
    Counts-->>Worker: Return request count
```

1. **Worker** calls **MerchantCounts** to record a request. The whole update runs on that same caller thread; the map does not submit it to an executor.
2. **MerchantCounts** calls `merge` on **CHM**, the `ConcurrentHashMap`. The map hashes `merchant-42`, mixes the hash bits, and uses the result to find a table slot.
3. **CHM** enters the monitor of **Bin head**. A **monitor** is the lock associated with a Java object that a `synchronized` block acquires. A competing writer that needs this same monitor cannot execute the protected update at the same time.
4. **CHM** checks that **Bin head** is still the head in the table slot. A writer must not update a bin it found before another operation replaced that slot. With the head confirmed, the map follows the nodes and compares the key.
5. **CHM** invokes **Long**'s `sum` through the function passed to `merge`. The worker adds the existing count and `1` while it still holds the bin monitor. **Long** returns the result, which is boxed for storage as a `Long`.
6. **CHM** stores the result in the matching node's `volatile` value field. A `volatile` field provides visibility between threads; it does not, by itself, make a sequence of reads and writes atomic.
7. **CHM** exits the monitor of **Bin head**. A competing writer can now acquire it and use the updated value as the starting point for its own addition.
8. **CHM** returns the merged count to **MerchantCounts**, which returns it to **Worker**. Neither return keeps the bin locked.

### Empty Bins, Collisions, and Growth

For an empty slot, `merge` can install a new node with **compare-and-set**, an operation that writes the new reference only if the slot still contains the expected reference, in this case `null`. No existing bin monitor is needed on this path. If two writers race to install the first node, only one can succeed on that empty slot. The other rechecks the table and selects the next applicable path. When both writers target the same key, the loser can now find the winner's entry and combine with it instead of replacing it blindly.

Different keys can share a bin even when their hashes differ, because the table index uses only some of the mixed hash bits. A bin can switch from a list to a tree when it grows crowded and the table is large enough. The implementation uses `ConcurrentHashMap.TreeBin` to manage that representation. A tree can improve lookup for a crowded bin, but keys that share a bin can still contend for the same update lock.

Growth is not performed by a dedicated map thread. When the map grows, threads performing updates can participate in moving entries to a larger table. The old table uses `ConcurrentHashMap.ForwardingNode` to mark a bin that has already moved and point to the new table. That lets an operation encountering a moved bin continue against the new table rather than treating the old slot as empty. If you know roughly how many distinct merchants the service will keep, an appropriate initial capacity can reduce growth during a burst. Excess capacity, on the other hand, consumes memory.

### Readers and Iterators

`ConcurrentHashMap.get` follows the entry for a key without taking the bin monitor used for the ordinary list-bin update above. A retrieval that observes an updated, non-null value has a **happens-before** relationship with the update that installed it. In practice, that means actions that happened before publishing the value are visible to the reader that obtains it. It does not mean that a `get` that overlaps an update has to return the new value. It also does not publish arbitrary changes that some thread makes to the value after insertion.

An iterator over the map is **weakly consistent**: it can run while the map is being updated, does not throw `ConcurrentModificationException` because of those updates, and may reflect some changes made after it was created. It is not a point-in-time image. The traversal tracks its position in the table and follows bin links; if it encounters forwarding nodes during growth, it can traverse the relevant part of the new table. A report that sums counts as it goes can therefore combine readings from different moments.

`CopyOnWriteArrayList` pays for a different traversal guarantee. A structural write such as `add` takes the list's write lock, copies the backing array with the requested change, and publishes the replacement. An iterator captures the array reference current when it is created and reads that array without taking the write lock. It sees a fixed set of references, not frozen copies of the referenced objects. A long-lived iterator can also keep an old backing array and its elements reachable.

### See It Yourself

Set a breakpoint in `java.util.concurrent.ConcurrentHashMap.merge` with JDK sources attached. Call `new MerchantCounts().recordRequest("merchant-42")` on a fresh instance, retain that instance, and call `recordRequest("merchant-42")` again on it. On the first call, watch the table initialize and the empty slot receive its first node. On the second, inspect the head of the occupied bin, step into the `synchronized` block, and watch the value change from `1` to `2`.

To see what contention looks like, run a test with several callers updating only `merchant-42` and take a thread dump with `jcmd <pid> Thread.print`. If the dump catches a waiting writer, look for a `BLOCKED` thread in `ConcurrentHashMap.merge` waiting to enter a monitor. A single dump can miss short waits; use it to confirm the path when you catch it, not to conclude that contention is absent when you do not.

**Key points**
- OpenJDK can install an entry in an empty bin without a bin monitor; an occupied bin has a different update path.
- A hot key or multiple hot keys sharing a bin can serialize writers while ordinary reads keep proceeding.
- Weakly consistent traversal and snapshot traversal have different guarantees and costs.

## Set Limits Before Traffic Sets Them for You

An audit writer is a **producer-consumer** problem: request threads produce events, and a worker consumes them. If arrivals outpace processing, the difference accumulates as a backlog. A thread-safe collection will preserve that backlog just as readily as it preserves normal traffic. Without a limit, the practical stopping point can be the process's memory limit.

`ArrayBlockingQueue` stores elements in a fixed-size array. Its read and write positions wrap around when they reach the end. A `ReentrantLock` protects queue state, including the positions and element count. Two `Condition` objects let threads wait for space or work without holding the lock. A producer using `put` can wait for space; a consumer using `take` waits for an event when the queue is empty. An insertion signals a waiting consumer, and a removal can signal a waiting producer.

```mermaid
flowchart TD
    Request["Request thread"]
    Offer["offer an audit event"]
    Open["Slot available: enqueue"]
    Full["Queue full: return false"]
    Writer["Audit writer takes event"]
    Policy["Apply overload policy"]
    Request --> Offer
    Offer --> Open
    Offer --> Full
    Open --> Writer
    Full --> Policy
```

1. **Request thread** creates an event and calls **offer an audit event** rather than writing to the slow destination itself.
2. If there is room, **Slot available: enqueue** adds the event and `offer` returns `true`. The queue now holds the event for the worker.
3. After admission, **Audit writer takes event** removes it for processing and frees a slot. The destination can still fail after removal.
4. If the queue has no room when checked, **Queue full: return false** tells the request thread that the event was not admitted.
5. On rejection, **Apply overload policy** is the caller's responsibility. For example, reject a request before committing any action that requires an audit event, rather than silently dropping that event afterward.

```java
package com.example.collections;

import java.time.Instant;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;

public final class AuditMailbox {
    public record AuditEvent(String merchantId, String action, Instant occurredAt) {}

    private final BlockingQueue<AuditEvent> pending;

    public AuditMailbox(int capacity) {
        this.pending = new ArrayBlockingQueue<>(capacity);
    }

    public boolean trySubmit(AuditEvent event) {
        return pending.offer(event); // No wait for queue space; false means not admitted.
    }

    public AuditEvent nextEvent() throws InterruptedException {
        return pending.take(); // Wait for work, without swallowing a shutdown interrupt.
    }
}
```

`offer` does not wait for capacity, but it can still wait to acquire `ArrayBlockingQueue`'s internal lock. It is not a promise of an immediate return. A timed `offer` lets you wait for space when the request can afford some delay. `put` can wait indefinitely for capacity; do not use it on request threads unless stalling those threads is an intentional part of your design. A worker should process the event after `take` returns, not while holding a queue lock.

Actions before submitting the event are visible to the worker after it takes the event. `AuditEvent` uses immutable components so the request thread cannot change the data after submission. Visibility is not durability: a process crash loses queued events, and `take` does not provide an acknowledgement or retry protocol. If a committed order must always have a recoverable audit record, persist the record with the order and deliver it from durable storage.

Choose capacity based on bounded memory, acceptable queue delay, and the bursts you intend to absorb. A thousand slots can postpone rejection, but they cannot increase the destination's processing rate. Track rejected submissions, event age at consumption, and destination errors. Increasing event age tells you the writer is falling behind even if the queue has not filled yet.

The counter has a different overload pattern. One merchant may account for a large share of updates, making that key **hot**, meaning it is accessed much more often than others. If the counter is only for metrics and no caller needs an exact value back from each increment, `LongAdder` can reduce contention by spreading increments across multiple internal values under contention and summing them on demand.

```java
package com.example.collections;

import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.LongAdder;

public final class MerchantRequestMetrics {
    private final ConcurrentHashMap<String, LongAdder> totals = new ConcurrentHashMap<>();

    public void recordRequest(String merchantId) {
        totals.computeIfAbsent(merchantId, ignored -> new LongAdder()).increment();
    }

    public long observedCount(String merchantId) {
        LongAdder total = totals.get(merchantId);
        return total == null ? 0L : total.sum(); // Not an atomic snapshot during updates.
    }
}
```

The map installs the adder; the adder makes concurrent increments safe. That split reduces repeated map writes when a counter already exists, but costs more state per busy counter. It is suitable for metrics, not for deciding whether the current request consumed the last available unit of a quota. The example does not remove entries. If you add removal, a caller can hold an adder that has just been detached from the map and increment it after another caller creates a replacement. Decide how to retire counters before adding eviction, and place a limit on the number of distinct keys you retain.

**Key points**
- A bounded queue turns an expanding backlog into a decision the caller can act on.
- Successful admission means “held in memory,” not “written durably.”
- Use `LongAdder` for contended metrics when concurrent reads need not be exact snapshots.
- Bound the number of retained keys as well as the number of queued events.

## What Concurrent Collections Are NOT

```mermaid
flowchart TD
    Safe["Collection operation is safe"]
    Safe --> Many["Several operations need one rule"]
    Safe --> Value["Stored value can still change"]
    Safe --> View["Traversal may see changes"]
    Many --> Rule["Protect the whole rule"]
    Value --> Own["Make the value safe"]
    View --> Stable["Choose a snapshot boundary"]
```

1. **Collection operation is safe** describes a guarantee the collection makes about an individual operation.
2. If **Several operations need one rule**, **Protect the whole rule** with a mechanism that spans those operations. Independent atomic updates cannot do that for you.
3. If a **Stored value can still change**, **Make the value safe** as well. The map protects its entry, not every later operation on the referenced object.
4. If **Traversal may see changes**, **Choose a snapshot boundary** according to the view you need. A traversal running without exceptions is not proof that its results came from one instant.

### Not a Transaction Across Keys

A **transaction** here means a group of changes that must take effect together or not at all. Suppose you move one processing slot from merchant A to merchant B. Two `compute` calls can each update their own key safely, but another thread can observe the debit before the credit. If the second call fails, the first is not undone.

For a small in-process rule, use one lock and make readers that depend on the rule take that lock too. Keep both values private so no caller can bypass the boundary. This example stores both balances in one immutable value and replaces it only after calculating the new balances.

```java
package com.example.collections;

public final class SlotLedger {
    public record Balances(int source, int target) {}

    private Balances balances;

    public SlotLedger(int source, int target) {
        if (source < 0 || target < 0) {
            throw new IllegalArgumentException("Balances must be nonnegative");
        }
        this.balances = new Balances(source, target);
    }

    public synchronized boolean transferOne() {
        if (balances.source() == 0 || balances.target() == Integer.MAX_VALUE) {
            return false;
        }
        balances = new Balances(balances.source() - 1, balances.target() + 1);
        return true;
    }

    public synchronized Balances snapshot() {
        return balances; // Readers use the same lock as writers.
    }
}
```

This coordinates threads that share one `SlotLedger` in one process. If several service instances own the same balances, put the rule in a shared system that can enforce it, such as a database transaction with appropriate concurrency control. A Java lock in one instance cannot protect data in another.

### Not Protection for Mutable Values

`computeIfAbsent(key, ignored -> new ArrayList<>()).add(event)` safely installs a list in a concurrent map, then calls `add` outside the map operation. Two threads can still mutate the same `ArrayList` concurrently. Moving `add` into a map callback is not enough if readers can obtain that same list and traverse it while a writer is changing it.

One alternative for short lists that change infrequently is to publish an immutable replacement on each write. The old list stays unchanged for callers that already have it.

```java
package com.example.collections;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;

public final class MerchantLabels {
    private final ConcurrentHashMap<String, List<String>> labels = new ConcurrentHashMap<>();

    public void add(String merchantId, String label) {
        labels.compute(merchantId, (ignored, previous) -> {
            List<String> replacement =
                    previous == null ? new ArrayList<>() : new ArrayList<>(previous);
            replacement.add(label);
            return List.copyOf(replacement); // Publish a list nobody can mutate.
        });
    }

    public List<String> forMerchant(String merchantId) {
        return labels.getOrDefault(merchantId, List.of());
    }
}
```

This copies the list while the map update is in progress, so the cost grows with the number of labels. It works here because the lists are short, updates are infrequent, and the elements are immutable strings. For a long, frequently updated history, choose a design that does not copy the entire history under contention.

### Not a Point-in-Time View

Do not interpret a sum over `counts.values()` as the total at one instant while updates continue. Even constructing `Map.copyOf(counts)` only makes the resulting map unmodifiable. The copy still has to gather entries from a source that may change during traversal.

For a listener registry, a `CopyOnWriteArrayList` gives the right scope of snapshot: one dispatch uses the registrations captured when its iterator started. The next dispatch can see a newer list. That property also means removal is not a cancellation guarantee: an in-flight dispatch can still call the removed listener.

```java
package com.example.collections;

import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Consumer;

public final class AuditListeners {
    private final CopyOnWriteArrayList<Consumer<AuditMailbox.AuditEvent>> listeners =
            new CopyOnWriteArrayList<>();

    public void register(Consumer<AuditMailbox.AuditEvent> listener) {
        listeners.addIfAbsent(listener);
    }

    public void unregister(Consumer<AuditMailbox.AuditEvent> listener) {
        listeners.remove(listener);
    }

    public void dispatch(AuditMailbox.AuditEvent event) {
        for (Consumer<AuditMailbox.AuditEvent> listener : listeners) {
            listener.accept(event); // The iterator uses one backing array for this dispatch.
        }
    }
}
```

`dispatch` calls listeners on the caller's thread. A slow listener delays later ones, and two callers can dispatch concurrently to the same listener. Snapshot iteration does not make callbacks safe or asynchronous. If you need a single consistent view across multiple data structures, capture that view while holding a common lock, or publish the whole view as one immutable value.

**Key points**
- Protect multi-step rules at their actual boundary, including the reads that depend on them.
- Give each stored mutable object its own safety policy, or replace it with an immutable value.
- An unmodifiable copy is not necessarily a point-in-time copy of its source.

## Putting It All Together

Review the order service by separating the outcomes it promises. `MerchantCounts` can give a caller its updated per-merchant count. `AuditMailbox` can tell a caller whether it admitted an event. `AuditListeners` can traverse the registrations captured when dispatch starts. None of those promises implies either of the others.

```mermaid
flowchart TD
    Requirement["State the required guarantee"]
    Requirement --> Counter["One key: atomic count"]
    Requirement --> Mailbox["Handoff: bounded admission"]
    Requirement --> Listeners["Dispatch: fixed registrations"]
    Counter --> Review["Test correctness and pressure"]
    Mailbox --> Review
    Listeners --> Review
```

1. **State the required guarantee** in terms a caller can check, such as “two increments against one key must add two.”
2. Choose **One key: atomic count** when requests share a merchant counter and the service needs each individual increment to take effect.
3. Choose **Handoff: bounded admission** when the application must communicate whether its worker queue accepted a unit of work.
4. Choose **Dispatch: fixed registrations** when changes to registration must affect future traversals without changing one already underway.
5. Bring all three to **Test correctness and pressure**. Verify the promised results first, then see where requests wait, are rejected, or use more memory as load grows.

A useful counter test releases two workers from a shared starting gate and checks the result after both finish. A `CountDownLatch` lets threads wait until a count reaches zero; here it serves as that gate. The timed `Future.get` bounds each wait for a task result, not the duration of the whole test. If a task does not terminate after a cancellation attempt, closing the executor can still hang. The other tests force a full queue with no consumer and change a list after taking an iterator. Neither needs a sleep to arrange the condition being checked.

```java
package com.example.collections;

import java.time.Instant;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

public final class ConcurrentCollectionsCheck {
    private ConcurrentCollectionsCheck() {}

    public static void main(String[] args) throws Exception {
        checkCounter();
        checkAdmission();
        checkSnapshot();
    }

    private static void checkCounter() throws Exception {
        MerchantCounts counts = new MerchantCounts();
        CountDownLatch start = new CountDownLatch(1);
        int updatesPerWorker = 10_000;

        try (var workers = Executors.newFixedThreadPool(2)) {
            Future<Void> first = workers.submit(
                    () -> recordBatch(counts, start, updatesPerWorker));
            Future<Void> second = workers.submit(
                    () -> recordBatch(counts, start, updatesPerWorker));

            start.countDown();
            try {
                first.get(5, TimeUnit.SECONDS);
                second.get(5, TimeUnit.SECONDS);
            } finally {
                first.cancel(true);
                second.cancel(true);
            }
        }

        require(counts.countFor("merchant-42") == 2L * updatesPerWorker,
                "Two workers must contribute every increment");
    }

    private static Void recordBatch(
            MerchantCounts counts, CountDownLatch start, int updates)
            throws InterruptedException {
        start.await();
        for (int update = 0; update < updates; update++) {
            counts.recordRequest("merchant-42");
        }
        return null;
    }

    private static void checkAdmission() {
        AuditMailbox mailbox = new AuditMailbox(1);
        var first = new AuditMailbox.AuditEvent("merchant-42", "created", Instant.EPOCH);
        var second = new AuditMailbox.AuditEvent("merchant-42", "confirmed", Instant.EPOCH);
        require(mailbox.trySubmit(first), "An empty mailbox must accept the first event");
        require(!mailbox.trySubmit(second), "A full mailbox must reject the second event");
    }

    private static void checkSnapshot() {
        var names = new CopyOnWriteArrayList<>(List.of("audit"));
        var snapshot = names.iterator();
        names.add("metrics");
        require(snapshot.next().equals("audit"), "The original listener must remain visible");
        require(!snapshot.hasNext(), "The old iterator must not see the new listener");
    }

    private static void require(boolean condition, String message) {
        if (!condition) {
            throw new AssertionError(message);
        }
    }
}
```

The counter check exercises a shared hot key. It does not prove correctness for all possible thread schedules, and the starting gate does not guarantee a particular interleaving. The correctness argument rests on `merge`'s atomic update guarantee. The check guards against changing the implementation back to separate reads and writes.

For a production load test, vary the number of distinct merchant IDs, not just the number of requests. Compare a burst concentrated on one merchant with the same volume spread across many. Slow the audit destination and confirm that the queue fills, callers follow the intended rejection policy, and admitted events do not age past the service's limit unnoticed. If registrations can change in bursts, measure that case too: snapshot iteration can be cheap while repeated array copies increase allocation. Those tests tell you whether the collection's costs fit the service, not just whether its methods work.

**Key points**
- Test committed outcomes, admission decisions, and traversal guarantees separately.
- Exercise hot keys and slow consumers; average throughput alone hides both.
- Choose the smallest guarantee that preserves correctness, and make overload behavior explicit.
