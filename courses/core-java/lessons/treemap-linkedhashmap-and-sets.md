# TreeMap, LinkedHashMap and Sets

A shipping service stores dispatch windows in a `HashMap`, a collection that associates keys with values without promising a traversal order. Finding a window by its exact opening time works. Finding the next window after 10:15 means inspecting every opening time and keeping the earliest one that qualifies.

The same service shows pending shipments in the order they arrived. It assembles the response from another `HashMap`. The order looks stable in a test with three entries, but the map never promised to preserve arrival order. Sorting by shipment ID would give a repeatable result, but it would answer a different question.

A batch import has a third problem: a carrier may send the same shipment ID twice. The importer keeps a list of IDs and scans it before accepting each row. It does more work as the batch grows, even though it never needs to associate a value with an ID.

After the change, `TreeMap` finds the next dispatch window, `LinkedHashMap` preserves the order in which shipments arrived, and `LinkedHashSet` accepts each ID once while retaining the order in which the importer first saw it. Each collection expresses a rule the service previously had to enforce itself.

**These collections make order and uniqueness explicit: `TreeMap` sorts keys, `LinkedHashMap` preserves a chosen traversal order, and a set keeps at most one element per equivalence rule.**

## Choose the Order You Mean

A map associates one value with each key. A set stores elements without a separate value. Before picking an implementation, name the operation you need: finding the next greater key, replaying arrival order, or checking whether you have seen an element before.

```mermaid
flowchart TD
    Q["What must the collection remember?"]
    M["Key and value"]
    S["Element only"]
    T["TreeMap"]
    L["LinkedHashMap"]
    TS["TreeSet"]
    LS["LinkedHashSet"]
    HS["HashSet"]
    Q -->|Mapping| M
    Q -->|Membership| S
    M -->|Sorted keys| T
    M -->|Arrival order| L
    S -->|Sorted elements| TS
    S -->|First seen order| LS
    S -->|No order required| HS
```
1. Start at **What must the collection remember?** Follow **Mapping** to **Key and value** if an opening time must retrieve a dispatch window. Follow **Membership** to **Element only** if you need to know whether an ID is present.
2. From **Key and value**, follow **Sorted keys** to **TreeMap** when key comparisons must answer queries about neighbors or ranges. Follow **Arrival order** to **LinkedHashMap** when a traversal must visit entries in the order you inserted them.
3. From **Element only**, follow **Sorted elements** to **TreeSet** if the set must also find neighbors. Follow **First seen order** to **LinkedHashSet** if a traversal must preserve the first occurrence of each element. Follow **No order required** to **HashSet** if membership is enough.

If you need only exact-key lookups and nobody consumes the traversal order, keep `HashMap`. Maintaining a tree or a linked order makes updates more expensive. Conversely, if the only sorting happens when you generate a daily report, sorting a copy at report time can be simpler than maintaining sorted order on every write.

The collections also disagree about what counts as the same key or element. `HashSet`, `LinkedHashSet`, and `LinkedHashMap` use `equals` to determine equality and `hashCode` to locate candidates. Their keys or elements must obey the rule that equal objects have equal hash codes. `TreeMap` and `TreeSet` use a comparison instead. A `Comparator` is a function that returns a negative number, zero, or a positive number depending on whether its first argument sorts before, at the same position as, or after its second argument. In a tree collection, zero means the two objects occupy the same position, even if `equals` says they are different.

**Key points**
- Sorted order, arrival order, and no promised order are three different contracts.
- Use a map for key-to-value associations and a set for membership.
- For a tree collection, a comparison of zero determines whether an entry already exists.

## Put the Contracts in Code

### Find a dispatch window by time

`NavigableMap` is a sorted map interface with methods for finding nearby keys and selecting ranges. For example, `ceilingEntry` finds the smallest key greater than or equal to the requested key. Use `higherEntry` instead when “next” excludes an exact match.

```mermaid
flowchart LR
    Q["Requested time: 10:15"]
    T["TreeMap: 09:00, 10:00, 10:30, 11:00"]
    C["ceilingEntry: 10:30"]
    R["subMap: 10:00, 10:30"]
    Q -->|At or after| T
    T -->|First qualifying entry| C
    T -->|From 10:00 to before 11:00| R
```
1. Start with **Requested time: 10:15**. The **At or after** arrow sends that time to **TreeMap: 09:00, 10:00, 10:30, 11:00**, whose keys are ordered by time.
2. The **First qualifying entry** arrow returns **ceilingEntry: 10:30**. That is the earliest usable opening; 10:00 is already too early.
3. The range query follows **From 10:00 to before 11:00** and yields **subMap: 10:00, 10:30**. It includes its lower bound but excludes its upper bound.

```java
package com.example.shipping;

import java.time.LocalTime;
import java.util.Map;
import java.util.NavigableMap;
import java.util.TreeMap;

public final class DispatchWindows {
    public static void main(String[] args) {
        NavigableMap<LocalTime, String> windows = new TreeMap<>();
        windows.put(LocalTime.of(11, 0), "Dock D");
        windows.put(LocalTime.of(9, 0), "Dock A");
        windows.put(LocalTime.of(10, 30), "Dock C");
        windows.put(LocalTime.of(10, 0), "Dock B");

        Map.Entry<LocalTime, String> next = windows.ceilingEntry(LocalTime.of(10, 15));
        if (next != null) {
            System.out.println(next.getKey() + " " + next.getValue());
        }

        NavigableMap<LocalTime, String> morning =
                windows.subMap(LocalTime.of(10, 0), true, LocalTime.of(11, 0), false);
        System.out.println(morning.navigableKeySet());
    }
}
```

The output is `10:30 Dock C` followed by `[10:00, 10:30]`. The map uses `LocalTime`’s natural order, the comparison defined by the type itself. This example represents one dispatch day and assumes one window per opening time. If two docks can open at 10:30, a second `put` at that time replaces the first value. Use a collection of windows per time, or choose a key that also identifies the dock.

The range returned by `subMap` is a *view*: it refers back to the original map rather than holding an independent copy. Updates to the original map appear in the view if their keys are in range. Removing a key through the view removes it from the original. Inserting 11:00 through this particular view throws `IllegalArgumentException` because 11:00 is outside its bounds. When you need an independent sorted map, use `new TreeMap<>(morning)`. That copies the mappings, not the objects they refer to.

### Preserve arrivals without sorting them

A default `LinkedHashMap` uses insertion order. Putting a new value for an existing key changes the value without moving the entry. Removing that key and inserting it again makes it a new arrival. A `LinkedHashSet` uses the same first-insertion rule for ordinary `add` calls. Its `add` method returns `false` when the element is already present, so you do not need a separate `contains` call.

```java
package com.example.shipping;

import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

public final class ArrivalOrder {
    public static void main(String[] args) {
        LinkedHashMap<String, String> pending = new LinkedHashMap<>();
        pending.put("S-204", "received");
        pending.put("S-101", "received");
        pending.put("S-204", "checked"); // Replacing a value keeps its position.
        System.out.println(pending);

        Set<String> accepted = new LinkedHashSet<>();
        for (String shipmentId : List.of("S-204", "S-101", "S-204", "S-305")) {
            if (accepted.add(shipmentId)) { // Only the first occurrence enters the set.
                System.out.println("Accept " + shipmentId);
            }
        }
        System.out.println(accepted);
    }
}
```

The map prints `{S-204=checked, S-101=received}`. The importer prints one acceptance each for `S-204`, `S-101`, and `S-305`, in that order, and the set prints `[S-204, S-101, S-305]`. A `TreeSet<String>` would instead visit `S-101` first because it sorts the IDs rather than remembering when they arrived.

**Key points**
- Use `ceilingEntry` for an inclusive lower bound and `higherEntry` for a strict one.
- A range view is live; copy it when callers need independent mappings.
- With default insertion order, updating a `LinkedHashMap` value or adding a duplicate to a `LinkedHashSet` does not move the entry.

## Under the Hood

These are ordinary Java objects. The empty constructors used in the dispatch and arrival examples leave the collections empty and do not start workers. Constructors that take existing contents, such as `new TreeMap<>(morning)`, populate the new instance during construction. In the examples, each collection method runs on the thread that calls it. In a server, that may be a request thread, and two requests can reach the same instance unless you design ownership or synchronization explicitly.

### TreeMap: comparisons guide each step

In OpenJDK 25, `TreeMap` stores a reference to the root of a *red-black tree*, a binary search tree that uses color rules to limit its height. A `TreeMap.Entry` holds a key, a value, references to its parent and two children, and a color. For each entry, smaller keys go left and larger keys go right. The tree uses its supplied `Comparator`, or the key’s natural order if no comparator was supplied. An empty map has no root entry.

```mermaid
sequenceDiagram
    participant C as Caller
    participant T as TreeMap
    participant K as Key order
    C->>T: put 10:30 with Dock C
    loop Until match or empty link
        T->>K: Compare with current key
        K-->>T: Negative, zero, or positive
    end
    alt Comparison is zero
        T->>T: Replace value
    else Empty link reached
        T->>T: Link entry and rebalance
    end
    T-->>C: Return previous value or null if no mapping existed
    C->>T: ceilingEntry for 10:15
    T->>T: Find least qualifying key
    T-->>C: Return entry snapshot or null
```
1. **Caller** calls `put` on a nonempty **TreeMap** with 10:30 and Dock C. The search starts at the root, not at the first entry in sorted order.
2. In **Until match or empty link**, **TreeMap** asks **Key order** to compare 10:30 with the current key. **Key order** returns a negative, zero, or positive result. The map follows the left link for a negative result, the right link for a positive result, and stops on zero. It repeats the comparison at each visited entry until it finds a match or an empty child link.
3. On **Comparison is zero**, **TreeMap** replaces the value at that position. It keeps the existing key object and does not add another tree node.
4. On **Empty link reached**, **TreeMap** links a new entry there and calls `fixAfterInsertion`. It restores the color rules by recoloring entries and, where needed, rotating them. A rotation changes parent and child links while preserving the relative order of the keys.
5. **TreeMap** returns the previous value to **Caller**, or `null` if there was no previous mapping. Since `TreeMap` permits null values, the return value alone does not distinguish an absent key from a key previously mapped to `null`.
6. **Caller** asks **TreeMap** for `ceilingEntry` at 10:15. `getCeilingEntry` finds the least qualifying key. **TreeMap** returns an entry snapshot or `null` if no key qualifies. This is not the internal node; `setValue` on the returned entry is unsupported.

For the last search, an exact match wins immediately. When the requested key is smaller than the current key, the current key qualifies, but its left subtree may have a closer one. When the requested key is greater and there is no right child to explore, the search can walk up parent links to find the first qualifying ancestor. It does not need to visit every key between 10:15 and 10:30.

The balancing rules keep `put`, `get`, and `remove` logarithmic in the number of entries. Navigation such as `ceilingEntry` also follows a path bounded by the tree height. That does not make comparisons free: a comparator that repeatedly parses labels or computes derived values adds work to every node visit. Store a key that is cheap to compare, such as `LocalTime`, rather than parsing a time string inside the comparator.

### LinkedHashMap: one lookup path, one traversal path

`LinkedHashMap` extends `HashMap`. It inherits the hash table, an array of buckets that groups entries by hash, and maintains a separate doubly linked list that defines traversal order. Each entry participates in the bucket structure and carries `before` and `after` references for its neighbors in the list. The map tracks the first and last entries as `head` and `tail`. The constructor sets the order mode; an empty default instance does not allocate the bucket array until the first insertion.

When you call `put`, the inherited `HashMap.putVal` locates a bucket and checks for an existing key. For an ordinary new entry, `LinkedHashMap.newNode` creates the entry and links it at the tail. For an existing entry, `putVal` updates its value and invokes `afterNodeAccess`. In insertion-order mode, that hook leaves the order alone. The bucket structure answers “where is `S-204`?”; following list links from `head` answers “which shipment arrived next?” A resize can change bucket positions without changing traversal order.

You can request *access order* with `new LinkedHashMap<>(16, 0.75f, true)`. Now, among other operations, a successful `get` counts as an access. `LinkedHashMap.get` finds the entry and calls `afterNodeAccess`; if the entry is not already last, the hook moves it to the tail. A lookup miss does not move anything. This distinction matters for concurrency and iteration: a read-looking call can change the list.

### Sets: the element becomes a backing-map key

OpenJDK 25 implements `HashSet` with a `HashMap`. When you call `HashSet.add`, it puts the element into the backing map as a key and uses a shared placeholder object as the value. No placeholder is allocated per element. The previous value tells the set whether the element was already present. `LinkedHashSet` uses the same mechanism with a `LinkedHashMap`, so its traversal follows the linked order.

`TreeSet` backs a newly constructed set with a `TreeMap`. Its `add` likewise stores the element as a key with a shared placeholder. Two elements whose comparison is zero use the same position in the tree. That is why `TreeSet` can offer `ceiling`, `higher`, and range views without maintaining a second index.

### See It Yourself

Run `DispatchWindows` and `ArrivalOrder` in a debugger with OpenJDK 25 sources attached. Break in `TreeMap.put` and `TreeMap.fixAfterInsertion`, then step through the comparison and inspect the parent and child links. Break in `TreeMap.getCeilingEntry` for the 10:15 query and note which nodes it visits; no sorted list is built for that call. For the arrival example, break in `LinkedHashMap.newNode` and `LinkedHashMap.afterNodeAccess`. The first insertion of `S-204` reaches the allocation hook; the later value replacement reaches the access hook without changing `head` or `tail`.

**Key points**
- `TreeMap` maintains sorted order as it inserts; it does not sort on each query.
- `LinkedHashMap` uses buckets for lookup and separate links for traversal.
- A successful `get` can change the order of an access-order map.
- Sets reuse maps and inherit their rules for identifying duplicates.

## What These Collections Are NOT

```mermaid
flowchart TD
    T["TreeMap and TreeSet"] -->|Comparison returns zero| C["One position, not two"]
    H["HashSet and LinkedHashSet"] -->|Element computes a different hash| K["Lookup can miss the element"]
    L["Access order LinkedHashMap"] -->|Successful get before the tail| O["Entry moves to the tail"]
```
1. In **TreeMap and TreeSet**, **Comparison returns zero** sends both keys or elements to **One position, not two**. A comparator that ignores part of the identity can silently discard an element or replace a mapped value.
2. For **HashSet and LinkedHashSet**, **Element computes a different hash** means the hash computed at lookup differs from the one computed at insertion. **Lookup can miss the element** because the backing-map entry still holds the insertion-time hash.
3. In **Access order LinkedHashMap**, **Successful get before the tail** leads to **Entry moves to the tail**. Treat that lookup as a mutation of traversal order, not as a read that can freely overlap other operations.

### A sorter that keeps every item

Suppose a dock manager wants to sort windows by opening time and retain one window per dock at each time. Comparing only the opening time answers “which time comes first?” but not “which window is this?” In a `TreeSet`, that missing distinction loses data. In a `TreeMap`, the later value can overwrite the first.

```java
package com.example.shipping;

import java.time.LocalTime;
import java.util.Comparator;
import java.util.Set;
import java.util.TreeSet;

public final class WindowOrdering {
    record Window(LocalTime opensAt, String dock) {}

    public static void main(String[] args) {
        Window east = new Window(LocalTime.of(10, 30), "East");
        Window west = new Window(LocalTime.of(10, 30), "West");

        Comparator<Window> byTime = Comparator.comparing(Window::opensAt);
        Set<Window> collapsed = new TreeSet<>(byTime); // Wrong: both docks compare as zero.
        collapsed.add(east);
        System.out.println(collapsed.add(west)); // false

        Set<Window> distinct = new TreeSet<>(
                byTime.thenComparing(Window::dock)); // Right: break ties by dock.
        distinct.add(east);
        System.out.println(distinct.add(west)); // true
    }
}
```

For these non-null key fields, the fixed comparator is *consistent with equals*: it returns zero exactly when the record’s generated `equals` returns `true`. That matters beyond insertion. Collections that disagree about equality can disagree on a membership check or on whether two sets are equal. If even two entries for the same dock at the same time must survive, use a list sorted for display or include a distinct window ID in both comparison and equality.

### A safe home for changing identity

Treat every field used by `equals`, `hashCode`, or a tree comparison as stable for as long as the object is stored. For example, if a shipment’s route changes, keep the route in the map value rather than making it part of a mutable key. A hash-based collection does not reindex an object when you modify it, and a tree does not move a node to its new sorted position.

```java
package com.example.shipping;

import java.util.HashSet;
import java.util.Set;

public final class ShipmentIdentity {
    record ShipmentId(String value) {}

    static final class MutableShipmentKey {
        private int number;

        MutableShipmentKey(int number) {
            this.number = number;
        }

        @Override
        public boolean equals(Object candidate) {
            return candidate instanceof MutableShipmentKey key && number == key.number;
        }

        @Override
        public int hashCode() {
            return number;
        }
    }

    public static void main(String[] args) {
        Set<MutableShipmentKey> wrong = new HashSet<>();
        MutableShipmentKey key = new MutableShipmentKey(204);
        wrong.add(key);
        key.number = 305; // Wrong: the set indexed this element using 204.
        System.out.println(wrong.contains(key)); // false

        Set<ShipmentId> seen = new HashSet<>();
        seen.add(new ShipmentId("S-204")); // Right: identity stays fixed.
        System.out.println(seen.contains(new ShipmentId("S-204"))); // true
    }
}
```

The first set can still expose the mutated object when you iterate, even though a lookup misses it. That is particularly confusing when a service can list a shipment but claims the same shipment does not exist. If identity really must change, remove the entry while its old identity still works, then insert it under the new identity. A record is a useful key when its components are themselves stable; storing a mutable list in a record does not make that list immutable.

### A production cache just because it can evict

An access-order `LinkedHashMap` can support *least recently used* eviction, but it does not evict by default. In this example, the caller explicitly removes the least recently accessed entry after an insertion takes the size over the limit. The eviction rule alone does not make a thread-safe cache. Here is a count-bounded example for one owning thread.

```java
package com.example.shipping;

import java.util.LinkedHashMap;

public final class LocalDockCache {
    public static void main(String[] args) {
        int maxEntries = 2;
        LinkedHashMap<String, String> docks = new LinkedHashMap<>(16, 0.75f, true);
        remember(docks, maxEntries, "S-204", "East");
        remember(docks, maxEntries, "S-101", "West");
        docks.get("S-204"); // A hit moves S-204 to the tail.
        remember(docks, maxEntries, "S-305", "North");
        System.out.println(docks.keySet()); // [S-204, S-305]
    }

    private static void remember(LinkedHashMap<String, String> docks, int maxEntries,
                                 String shipmentId, String dock) {
        docks.put(shipmentId, dock);
        if (docks.size() > maxEntries) {
            docks.pollFirstEntry(); // Remove the least recently accessed entry.
        }
    }
}
```

For a wrongly shared version, imagine two request threads running `remember` on the same map without coordination. The `put`, size check, and eviction are three operations, not one. One thread can observe a size changed by the other and evict an extra entry. Even a successful `get` can rearrange the same links the other thread is using. Calling `get` for a non-tail entry while iterating that map can also invalidate the iterator in a single thread.

For a small shared map, one lock can protect all accesses, including iteration and the complete update-and-evict sequence. Keep slow loading work outside that lock, or requests can queue behind a slow database call. If you need expiration, a memory-based limit, or coordinated loading to stop many simultaneous misses from calling the database, choose a cache designed for those requirements. An entry limit counts mappings, not the bytes their values retain.

**Key points**
- Use a tie-breaker when distinct items would otherwise compare as zero.
- Keep the fields used for equality, hashing, and sorting stable while stored.
- Treat access-order reads as mutations and protect compound operations as a unit.

## Putting It All Together

For the shipping service, the collections belong at different boundaries. A `TreeMap` holds the dispatch times for one day. A `LinkedHashMap` gives a pending-shipments response an explicit arrival order. A `LinkedHashSet` tracks accepted IDs for one import. Give each collection a lifetime that matches the question it answers.

```mermaid
flowchart LR
    B["Carrier batch"] -->|Parse shipment ID| S["LinkedHashSet for this batch"]
    S -->|Duplicate ID| D["Skip duplicate row"]
    S -->|First occurrence| P["LinkedHashMap of pending shipments"]
    P -->|Read in arrival order| W["TreeMap of dispatch windows"]
    W -->|Ceiling entry found| A["Assign next window"]
    W -->|No ceiling entry| N["Keep shipment pending"]
```
1. **Carrier batch** supplies a row. **Parse shipment ID** extracts its identity before checking **LinkedHashSet for this batch**, which tracks the IDs already accepted in this import.
2. On **Duplicate ID**, take **Skip duplicate row**. The original entry stays in place and the duplicate does not create a second pending shipment.
3. On **First occurrence**, add the shipment to **LinkedHashMap of pending shipments**. The insertion records its position for traversal and lets later status updates address it by ID.
4. **Read in arrival order** visits those pending entries in that order. For each shipment, query **TreeMap of dispatch windows** with the earliest time at which it can leave.
5. If **Ceiling entry found**, take **Assign next window**: the map supplied the earliest available key at or after the requested time. Whether that window still has capacity is a separate business rule.
6. If there is **No ceiling entry**, take **Keep shipment pending**. Do not silently fall back to the last window; its opening time may already be too early.

Keep limits in the design. A set scoped to one batch forgets duplicates when that batch ends. That is correct for a file-local check, but it cannot stop the same shipment from being imported by another process or after a restart. If shipment IDs must be unique across imports, enforce that rule in persistent storage, for example with a database uniqueness constraint. A process-local set may still avoid redundant work within one batch.

Also budget for traversal and retention. A `LinkedHashMap` traversal visits entries via its links, so its traversal time is proportional to the number of entries rather than the number of buckets plus entries. It pays for those links on every entry. A `TreeMap` pays for tree links and comparisons, but it can answer a next-window query without scanning the schedule. Under concurrent load, an expensive comparator inside a locked section extends the wait for every caller sharing that lock. If order is only needed at an output boundary, consider sorting a copy instead of paying to maintain order on every update.

Finally, test the contract that motivated the choice. Check that `ceilingEntry` returns an exact match, the next later window for a gap, and `null` after the last window. Check that a second `put` changes the status without changing the arrival position. When testing traversal order, compare a list of the observed keys against the expected sequence: `Map.equals` and `Set.equals` test contents, not iteration order.

**Key points**
- Choose the collection from the operation your service must perform, not from accidental test output.
- Keep in-memory state scoped to the batch, request, or schedule it represents.
- Test ordering and boundary conditions explicitly; equality alone does not test order.
