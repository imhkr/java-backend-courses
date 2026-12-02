# The Collections Framework

At 9 a.m., an order service receives `O-104`, `O-105`, and then `O-104` again. The last entry is a retry. The support screen needs to show all three arrivals, but the packing team should get only one entry for each order.

The first implementation puts everything in one list. To find an order’s current status, the service walks the list. To avoid sending a retry to the packing team, it walks the list again. Adding more orders makes each of those checks do more work.

The replacement gives each question its own structure. A list records arrivals in order, including retries. A set remembers which IDs have been seen. A map associates each ID with a status. A queue holds accepted orders until a worker takes them.

The change is not about memorising four class names. It is about saying which facts your code must preserve: order, duplicates, membership, lookup by key, or the next item to process. Once those requirements are explicit, you can choose an implementation and explain what it costs.

**The Java Collections Framework is the set of interfaces, implementations, and utility methods for storing, finding, ordering, and processing groups of objects.**

## Start With the Contract

An **interface** names operations and states what callers can rely on. An **implementation** supplies those operations with a particular storage design. `List` is an interface; `ArrayList` is an implementation. A `List` promises positional access, but it does not promise that getting the item at position 200 is equally cheap in every implementation.

Before picking an implementation, write down what a correct answer looks like. In the order service, “show me the arrivals” and “have we seen this ID?” concern the same IDs, but they are not the same question. Dropping duplicates answers the second question and breaks the first.

```mermaid
flowchart TD
    Start["What must the code preserve?"]
    Start --> List["List: positions and duplicates"]
    Start --> Set["Set: unique membership"]
    Start --> Map["Map: one value per key"]
    Start --> Queue["Queue: the next item"]
```

1. **What must the code preserve?** starts the decision with a requirement, not a class name. One feature may need several answers.
2. **List: positions and duplicates** keeps each arrival at a position, so the support screen can show both occurrences of `O-104`.
3. **Set: unique membership** records whether `O-104` is present, without recording how often it appeared.
4. **Map: one value per key** associates `O-104` with a status. Updating that key changes the association rather than adding another key.
5. **Queue: the next item** exposes the item that should be processed next. The queue’s ordering rule determines which item that is.

`Collection<E>` is the common interface for groups of elements; `E` is the element type. `List`, `Set`, and `Queue` all extend `Collection`, directly or indirectly. `Map<K, V>` belongs to the framework but does not extend `Collection`: its basic unit is an association between a key of type `K` and a value of type `V`. A map can expose its keys as a `Set<K>`, its values as a `Collection<V>`, and its key-value entries as a `Set<Map.Entry<K, V>>`.

Be precise about **order**. Encounter order is the order in which traversal visits elements. Insertion order is the order in which elements were added. Sorted order comes from comparing elements or keys. `ArrayList` visits elements in their current positional order; `LinkedHashSet` preserves insertion order for ordinary `add` calls; `HashSet` promises no encounter order. An order you happen to observe from a `HashSet` is not an order you can put in an API contract.

For work to process, **first in, first out** means the first item added is the first item taken. An `ArrayDeque` used through `Queue` gives you that behaviour. A `PriorityQueue` answers a different question: which item comes first according to its ordering rule? Also, not every operation shown on a collection interface is supported by every implementation. A method accepting `List<String>` can rely on indexed reads, but it cannot assume the caller’s list accepts `add`.

**Key points**
- Choose `List`, `Set`, `Map`, or `Queue` by what the caller must preserve.
- `Map` belongs to the framework but is not a subtype of `Collection`.
- Encounter order, mutation support, and operation cost are separate decisions.

## Make the Operations Visible

Suppose you start with an `ArrayList` for arrivals and use it for duplicate detection too. The implementation is correct: `contains` detects a retry without dropping it from the history. The problem is the cost of answering a membership question by searching a growing record of events.

```java
package com.example.orders;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.Queue;

final class LinearOrderIntake {
    private final List<String> arrivals = new ArrayList<>();
    private final Queue<String> pending = new ArrayDeque<>();

    void receive(String orderId) {
        Objects.requireNonNull(orderId, "orderId");
        boolean firstArrival = !arrivals.contains(orderId); // Searches past arrivals.
        arrivals.add(orderId);
        if (firstArrival) {
            pending.add(orderId);
        }
    }
}
```

Give the history and the membership check separate jobs. `Set.add` returns `true` when it changes the set and `false` when the element was already present. You do not need to ask `contains` and then separately add the same ID. Here the map has a distinct purpose: it records a status that can change without changing when the ID was first seen.

```mermaid
flowchart TD
    Receive["receive"]
    Arrivals["arrivals: append ID"]
    Seen["seen: new ID?"]
    Accepted["statuses: set ACCEPTED"]
    Pending["pending: enqueue ID"]
    Retry["Retry: leave work unchanged"]
    Receive --> Arrivals --> Seen
    Seen -->|Yes| Accepted --> Pending
    Seen -->|No| Retry
```

1. **receive** takes an order ID. The code rejects `null` before changing any structure because it needs a real ID for each arrival.
2. **arrivals: append ID** records the event before checking membership. Both first arrivals and retries belong in this list.
3. **seen: new ID?** calls `Set.add`. A new member goes down **Yes**; an existing member goes down **No**.
4. **statuses: set ACCEPTED** creates the initial status only on **Yes**, so a retry cannot reset an order that was already handed out.
5. **pending: enqueue ID** puts a newly accepted ID at the tail for later processing.
6. **Retry: leave work unchanged** ends the **No** branch without writing a status or adding another queue entry.

```java
package com.example.orders;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Queue;
import java.util.Set;

public final class OrderIntake {
    public enum Status {
        ACCEPTED, HANDED_OUT
    }

    private final List<String> arrivals = new ArrayList<>();
    private final Set<String> seen = new HashSet<>();
    private final Map<String, Status> statuses = new HashMap<>();
    private final Queue<String> pending = new ArrayDeque<>();

    public void receive(String orderId) {
        Objects.requireNonNull(orderId, "orderId");
        arrivals.add(orderId);
        if (seen.add(orderId)) { // The return value answers whether this is new.
            statuses.put(orderId, Status.ACCEPTED);
            pending.add(orderId);
        }
    }

    public String takeNext() {
        String orderId = pending.poll();
        if (orderId != null) {
            statuses.put(orderId, Status.HANDED_OUT);
        }
        return orderId;
    }

    public Status statusOf(String orderId) {
        return statuses.get(orderId);
    }

    public List<String> arrivalSnapshot() {
        return List.copyOf(arrivals);
    }
}
```

`Queue.poll` returns and removes the next element, or returns `null` if there is none. `ArrayDeque` does not allow `null` elements, so `null` cannot be confused with a queued ID. `statusOf` also returns `null` for an unknown ID; that is unambiguous because this class never stores a null status.

Keeping `seen` and `statuses` separate makes the two roles visible, but it duplicates information in this implementation: every ID in `seen` also has a status after `receive` completes. If both facts always have the same lifetime, use the map to answer both questions. The following class replaces the set and map for that part of the design. It relies on its map never storing `null` values.

```java
package com.example.orders;

import java.util.HashMap;
import java.util.Map;
import java.util.Objects;

final class OrderStatusIndex {
    private final Map<String, OrderIntake.Status> statuses = new HashMap<>();

    boolean acceptFirstArrival(String orderId) {
        Objects.requireNonNull(orderId, "orderId");
        return statuses.putIfAbsent(orderId, OrderIntake.Status.ACCEPTED) == null;
    }

    OrderIntake.Status statusOf(String orderId) {
        return statuses.get(orderId);
    }
}
```

`putIfAbsent` leaves an existing non-null status alone and returns it. If the key is absent, it stores `ACCEPTED` and returns `null`. This is a rule about the meaning of the operation, not a promise that `HashMap` becomes safe to share between threads. The `OrderIntake` example assumes one thread owns the whole object.

**Key points**
- A list can answer a membership question, but repeated searches may dominate the cost.
- `Set.add` reports whether membership changed; `Queue.poll` reports an empty queue with `null`.
- Keep two structures for two independent facts, not just because both fit the example.

## Under the Hood

An interface call does not mean Java searches a catalogue of collection implementations. At construction time, the `OrderIntake` fields get references to concrete objects. At run time, a call such as `seen.add(orderId)` uses the method of the actual receiver, a `HashSet`. This selection is called **dispatch**. The field type limits what the source code can ask for; the object determines how the request is carried out.

The interesting trace is a call to `receive` for a previously unseen ID. In the OpenJDK 25 implementation, the `HashSet` already owns a backing `HashMap` when the set is constructed. The backing map’s table, an array of buckets used to group entries by hash, is allocated when needed on insertion. The separate `statuses` map has its own table. Neither map shares a table with the other.

```mermaid
sequenceDiagram
    participant I as OrderIntake
    participant L as Arrivals
    participant S as Seen
    participant M as Statuses
    participant Q as Pending
    I->>L: add orderId
    L-->>I: Appended
    I->>S: add orderId
    S-->>I: New member
    I->>M: put ACCEPTED
    M-->>I: No previous status
    I->>Q: add orderId
    Q-->>I: Enqueued
```

1. **OrderIntake** calls `add` on **Arrivals**, the `ArrayList`. **Arrivals** stores the ID reference at the next available position and returns success. If the backing array has no room, the list first grows it.
2. **OrderIntake** calls `add` on **Seen**, the `HashSet`. **Seen** delegates to its own backing `HashMap`, which finds no equal key and creates an entry. **Seen** returns `true`, shown as **New member**.
3. **OrderIntake** calls `put` on **Statuses**, a different `HashMap`, using the ID as the key and `ACCEPTED` as the value. **Statuses** returns `null`, shown as **No previous status**; this code does not need the return value.
4. **OrderIntake** calls `add` on **Pending**, the `ArrayDeque`. **Pending** adds the ID at the tail and returns success, shown as **Enqueued**. The ID is now available to a later `takeNext` call.

`ArrayList` stores references in an array. Its default constructor starts with no per-list element storage to fill; the first append acquires room. Subsequent appends write into that array until capacity runs out. Growing allocates a larger array and copies existing references. It does not copy the `String` objects. This makes an indexed read direct and a long run of appends cheap on average, even though an individual growth operation may copy many entries.

In OpenJDK 25, `HashSet.add` calls `HashMap.put` with the element as the key and a shared marker object as the value. The map computes a hash from the key’s `hashCode`, mixes high bits into lower bits, and uses the table length to select a bucket. A **collision** occurs when distinct keys select the same bucket. The map cannot use the bucket alone to decide equality: it compares stored hashes and checks key identity or equality for a matching candidate. This is why equal keys must have equal hash codes, but keys with equal hash codes need not be equal.

For a new ID, the map stores a reference to the key and to the marker. For a retry whose string is equal to the original, the map finds an existing entry and returns the marker as the previous value. `HashSet.add` therefore returns `false`. The caller skips both the status write and the queue add. No background process marks the ID as a duplicate. The membership check and the branches all run on the thread that called `receive`.

`ArrayDeque` stores references in a circular array, meaning its head and tail positions can wrap from the last slot back to the first. Adding at the tail does not require shifting all the elements. Removing from the head clears the vacated slot so the deque no longer holds the removed reference. If the deque runs out of room on insertion, it grows. There is no worker attached to it: **Pending** holds work until your code calls `poll` on it.

The fast path and the growth path have the same return values but different costs. As the hash maps grow, they occasionally allocate a larger table and redistribute entries. As the arrays grow, they copy references. One request can hit more than one of these events because it updates several structures. Given normal hash distribution, membership and key lookup have expected constant cost with respect to the number of entries. That expectation does not turn any single call into a latency guarantee.

### See It Yourself

Compile the example with debug information and run the `IntakeDemo` from the last section with the Java debugger. The other example classes are not needed for this run.

```bash
mkdir -p out
javac -g -d out \
  src/main/java/com/example/orders/OrderIntake.java \
  src/main/java/com/example/orders/IntakeDemo.java
jdb -classpath out com.example.orders.IntakeDemo
```

At the `jdb` prompt, enter `exclude none` so that stepping can enter JDK classes (jdb skips `java.*`, `javax.*`, `sun.*`, `com.sun.*` and `jdk.*` by default). Then enter `stop in com.example.orders.OrderIntake.receive` and `run`. Use `next` to move through the method by source line. When the current line is `if (seen.add(orderId))`, use `step` to enter `java.util.HashSet.add`; step again at the call to see `java.util.HashMap.put`, and use `where` to inspect the stack. Continue until the second call for `O-104` and watch the branch skip the status write and enqueue. Stepping through the first call and the retry is enough to see where the decision lives without timing either execution.

**Key points**
- Interface calls dispatch to concrete objects created when `OrderIntake` is constructed.
- In OpenJDK 25, `HashSet` uses a `HashMap` with elements as keys and a shared marker value.
- Array and table growth happen on the calling thread, not in a background maintenance thread.

## Costs and Failure Modes

Operation cost describes how work changes as the collection grows. **Constant cost** means the amount of collection work does not grow with its size. **Linear cost** means it can grow in proportion to size. **Amortised constant cost** means a sequence of operations costs a constant amount per operation on average across the sequence, even though some operations are more expensive. This is the useful distinction between an `ArrayList` index read and an append that may trigger growth.

The wrong example calls `contains` before every append. If the current list has 50,000 arrivals and the next ID is new, it may compare against all 50,000. A run of all-new arrivals repeats the scan as the list grows. The hash-based version avoids that full scan under normal hashing, but it pays for extra storage and for maintaining an additional structure. For a list that is capped at a handful of entries and rarely queried, the scan may be the simpler choice.

Under load, first ask whether you have a slow operation or an unlimited working set. A working set is the data the service keeps available in memory. `arrivals` keeps every event, while `seen` and `statuses` keep distinct IDs. If the producer is faster than the consumer, `pending` grows too. The end of the traffic spike does not remove the history or the status entries. Those collections still hold references and keep their contents reachable.

```mermaid
flowchart TD
    Producer["Incoming orders"]
    Faster["Arrivals outpace packing"]
    Backlog["Pending queue grows"]
    Heap["Larger backing array as capacity grows"]
    Limit["Admission limit"]
    Response["Delay or reject new work"]
    Producer --> Faster --> Backlog --> Heap
    Producer --> Limit
    Limit -->|New work at capacity| Response
```

1. **Incoming orders** may take the unbounded path through the service or the path that applies an admission limit before accepting work.
2. **Arrivals outpace packing** when new distinct orders are enqueued faster than workers can remove them.
3. **Pending queue grows** because `ArrayDeque` has no configured capacity limit. The difference between enqueue and dequeue rates accumulates as a backlog.
4. **Larger backing array as capacity grows** means the queue needs more space for reference slots once the backlog exceeds its current capacity. Enqueueing an ID does not create another `String`; in this example, other collections already hold that ID.
5. **Admission limit** places a bound on how much new work you accept. Enforce it before you update other state if an order that cannot be queued must not appear accepted.
6. **Delay or reject new work** is the outcome at capacity. Delaying slows the producer; rejecting returns a failure the caller must handle. Neither action prunes the arrival history.

A bounded queue addresses backlog, not retention of history. Give each retained fact a lifetime: perhaps the application needs to display only the most recent arrivals, while order status belongs in durable storage. Do not expire `seen` earlier than the period in which a retry must still count as a duplicate. Otherwise memory usage improves by making the system incorrect.

A different failure happens when key fields change after insertion. A map key must behave consistently under equality and hashing for as long as it is stored. Renaming an order’s external ID by mutating the key object does not move its entry. A later lookup uses the key’s current hash and equality, while the existing entry was placed using the old hash.

```java
package com.example.orders;

import java.util.HashMap;
import java.util.Map;

final class OrderKeyExamples {
    static boolean lookupAfterRenamingMutableKey() {
        Map<MutableOrderKey, String> statuses = new HashMap<>();
        MutableOrderKey key = new MutableOrderKey("O-104");
        statuses.put(key, "ACCEPTED");
        key.id = "O-105"; // Wrong: changes the hash of a key already in the map.
        return statuses.containsKey(key); // false with these IDs in OpenJDK 25.
    }

    static String lookupWithStableKey() {
        Map<OrderKey, String> statuses = new HashMap<>();
        statuses.put(new OrderKey("O-104"), "ACCEPTED");
        return statuses.get(new OrderKey("O-104")); // ACCEPTED: equal, stable keys.
    }

    private record OrderKey(String id) {}

    private static final class MutableOrderKey {
        private String id;

        private MutableOrderKey(String id) {
            this.id = id;
        }

        @Override
        public boolean equals(Object other) {
            return other instanceof MutableOrderKey key && id.equals(key.id);
        }

        @Override
        public int hashCode() {
            return id.hashCode();
        }
    }
}
```

A record has a final field for each component and gets implementations of `equals` and `hashCode` unless it declares them explicitly. Here the component is a `String`, whose contents cannot change, so `OrderKey` is stable. A record containing a mutable object would not automatically make that object stable. If an identifier really must change, make the change an explicit operation on the index: remove the old key and insert a new key, or index by a different identifier that never changes.

**Key points**
- Expected and amortised costs explain throughput; neither promises the cost of the next call.
- Bound pending work and set retention rules for history and membership separately.
- Do not mutate fields that contribute to the equality or hash of a stored key.

## What the Collections Framework Is NOT

A collection type answers only some questions about the data you hold. It does not say who owns that data, whether a group of operations is indivisible, or whether the contents survive a process restart. Those guarantees belong in the design of the component that uses the collection.

```mermaid
flowchart TD
    Contract["Collection contract"]
    Owner["Ownership: view or snapshot"]
    Concurrency["Concurrency: coordinate changes"]
    Storage["Durability: use external storage"]
    Contract --> Owner
    Contract --> Concurrency
    Contract --> Storage
```

1. **Collection contract** describes the container’s operations and their guarantees. It is the starting point, not the complete contract for an order service.
2. **Ownership: view or snapshot** asks whether a caller should observe future changes to the original collection or see a result fixed at the time of the call.
3. **Concurrency: coordinate changes** asks whether multiple threads can operate on shared state and what must remain consistent when they do.
4. **Durability: use external storage** asks which facts must survive the loss of the Java process; keeping them in a collection does not meet that requirement.

### Not an Ownership Boundary

An **unmodifiable view** prevents the reader from changing the collection through that view, but it still reads the backing collection. A **snapshot** captures the collection’s contents at one point in time. If a support request creates a report before the next order arrives, a view and a snapshot can produce different reports.

```java
package com.example.orders;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

public final class ArrivalReports {
    public static void main(String[] args) {
        List<String> arrivals = new ArrayList<>(List.of("O-104"));
        List<String> reportView = Collections.unmodifiableList(arrivals); // Still live.
        List<String> reportSnapshot = List.copyOf(arrivals); // Fixed membership.

        arrivals.add("O-105");

        System.out.println(reportView);     // [O-104, O-105]
        System.out.println(reportSnapshot); // [O-104]
    }
}
```

`List.copyOf` produces an unmodifiable list and rejects null elements. It does not copy the objects in the list. This report contains strings, so copying references is enough. If it contained mutable order objects, changes to those objects could still appear in the report. Also, building a snapshot from a mutable source requires that the source be safe to read during the copy. Copying does not repair a race with a writer.

### Not a Transaction Across Collections

A **race** is a bug in which the result depends on how concurrent operations interleave. Replacing `HashMap` with `ConcurrentHashMap` can make operations on that map safe for concurrent use. It does not make `receive` one indivisible operation across `arrivals`, `seen`, `statuses`, and `pending`. A reader could otherwise observe `ACCEPTED` before an ID is enqueued, and the remaining ordinary collections are still not safe to mutate concurrently.

For a small in-memory component that needs shared access, one option is a single **monitor**, a lock used by `synchronized` methods. Every access to the shared state must go through the same wrapper instance; the wrapper creates and keeps its own delegate so callers cannot bypass that lock.

```java
package com.example.orders;

import java.util.List;

public final class SynchronizedOrderIntake {
    private final OrderIntake delegate = new OrderIntake();

    public synchronized void receive(String orderId) {
        delegate.receive(orderId);
    }

    public synchronized String takeNext() {
        return delegate.takeNext();
    }

    public synchronized OrderIntake.Status statusOf(String orderId) {
        return delegate.statusOf(orderId);
    }

    public synchronized List<String> arrivalSnapshot() {
        return delegate.arrivalSnapshot();
    }
}
```

This serialises calls on the wrapper. It does not group two separate calls into one, or undo a change if a later step fails. Copying a large history holds the same lock used by `receive`, so a reporting call can make intake callers wait. If one thread already owns the component, there is no reason to pay that cost.

### Not Durable Storage

**Durability** means accepted data survives a process failure under the guarantees of the storage system. An `ArrayDeque` entry is not durable, and a map’s `ACCEPTED` value is not an acknowledgement from a packing worker. In the example, `HANDED_OUT` says only that `takeNext` removed the ID and returned it to the caller.

If the service loses an accepted order when it restarts, adding another collection does not fix the failure. Persist acceptance and arrange for pending work to be recoverable. A local list can still format a response and a local map can still speed up a lookup, but neither should be the only record of a commitment you must keep.

**Key points**
- An unmodifiable view is live; a shallow snapshot fixes membership, not element state.
- A thread-safe collection protects its own operations, not a workflow across several collections.
- An in-memory queue is not a durable record or proof that work finished.

## Putting It All Together

Return to `O-104`, `O-105`, and the retry of `O-104`. The example has two observable histories: what arrived and what was handed out. Those histories are supposed to differ. A demo that prints both makes it easy to check that the code preserves the information support needs without sending duplicate work to packing.

```mermaid
flowchart TD
    Input["Receive O-104, O-105, O-104"]
    History["History keeps all three"]
    Queue["Queue keeps first arrivals"]
    First["First poll returns O-104"]
    Second["Second poll returns O-105"]
    Empty["Third poll returns null"]
    Input --> History
    Input --> Queue
    Queue --> First --> Second --> Empty
```

1. **Receive O-104, O-105, O-104** makes three calls, including a retry whose ID is already in the membership set.
2. **History keeps all three** because each receive call appends an ID, regardless of whether it changes the set.
3. **Queue keeps first arrivals** because only a new member gets a pending entry. It holds `O-104` before `O-105`.
4. **First poll returns O-104** and the enclosing `takeNext` call changes that order’s status to `HANDED_OUT`.
5. **Second poll returns O-105** and `takeNext` changes its status in the same way.
6. **Third poll returns null** because no pending entries remain. The history and the two statuses are still available.

```java
package com.example.orders;

public final class IntakeDemo {
    public static void main(String[] args) {
        OrderIntake intake = new OrderIntake();
        intake.receive("O-104");
        intake.receive("O-105");
        intake.receive("O-104");

        System.out.println(intake.arrivalSnapshot());
        System.out.println(intake.takeNext());
        System.out.println(intake.takeNext());
        System.out.println(intake.takeNext());
        System.out.println(intake.statusOf("O-104"));
    }
}
```

```text
[O-104, O-105, O-104]
O-104
O-105
null
HANDED_OUT
```

When reviewing a collection choice, read the operations in the hot path, the code executed most often. If you see `contains` on an ever-growing list, ask whether repeated membership checks justify an index, a separate structure that makes a lookup cheaper. If someone switches a hash-based set to an insertion-ordered set, ask who relies on that order. If they return a list from a component boundary, ask whether its contents should follow future writes.

Then ask which guarantees the component must supply itself. In this example, one owner controls the mutation, `List.copyOf` protects report membership, and the dequeue order is explicit. The example deliberately does not promise bounded memory or recovery after restart. Those are different requirements, and choosing a different collection alone will not satisfy them.

**Key points**
- Check each guarantee separately: recorded arrivals, unique acceptance, FIFO handout, and current status.
- Choose the simplest implementation whose operation costs fit the access pattern.
- Review order, ownership, capacity, and durability before publishing a collection-backed API.
