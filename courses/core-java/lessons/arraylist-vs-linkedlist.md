# ArrayList vs LinkedList

A shipping endpoint loads 50,000 shipment IDs into an `ArrayList`. It walks the IDs in order, marks the ones that need manual review, and returns a page of the result. Most requests finish quickly, but a large batch spends too much time inserting review markers near the front.

The team switches to `LinkedList` because it has heard that inserting into a linked list takes constant time. The insertions still take longer as the batch grows. Worse, the response code reads each item by its numbered position, and that part is now slower too.

The mistake is treating “find position 12,000” and “insert here” as one operation. With `LinkedList`, finding a position can cost more than changing the links at that position. With `ArrayList`, finding the position is cheap, but inserting there can mean moving many of the references that follow it.

The fix is to walk the original list once and append IDs and review markers to a new `ArrayList`. That removes the repeated searches and shifts. The response also keeps the fast numbered access it needs. The team changes the algorithm instead of choosing a different container for the same algorithm.

**`ArrayList` stores an ordered sequence in a resizable array of references, while `LinkedList` stores it in nodes that each link to both their predecessor and their successor.**

## Find the Position, Then Change the List

An **index** is a zero-based position: index `0` identifies the first element. The `List` interface lets you read, replace, insert, or remove elements by index. Both implementations give those operations the same meaning. Neither promises that finding the index and making the change will cost the same amount of work.

Use **size** for the number of elements in the list and **capacity** for the number of slots in an `ArrayList`’s current backing array. An array slot holds a reference to an element, not the element object itself. A list can have size `3` and capacity `8`; five slots are unused. A `LinkedList` has no backing array to reserve. It allocates one node per entry and keeps references to the first and last nodes.

```mermaid
flowchart LR
    A["ArrayList"] --> B["Backing array"]
    B --> C["Slot 0"]
    B --> D["Slot 1"]
    B --> E["Unused slots"]
    F["LinkedList"] --> G["First node"]
    F --> H["Last node"]
    G <--> I["Middle node"]
    I <--> H
```
1. `ArrayList` refers to `Backing array`, which holds the list’s element references in order.
2. `Slot 0` and `Slot 1` hold the first two references. The array can address either slot directly by index.
3. `Unused slots` are reserved space beyond the current size. They can accept later appends without a new array.
4. `LinkedList` refers directly to `First node` and `Last node`. It does not keep an array of node addresses.
5. `First node` and `Middle node` link to each other; so do `Middle node` and `Last node`. To find the middle entry by index, the list follows a link from an end.

The table uses `n` for the current size and `i` for an index. `O(1)` means the structural work stays bounded as `n` grows; `O(n)` means it can grow in proportion to `n`. The costs exclude the work done by your own code on each element. **Amortized** means the cost is averaged over a series of operations, not that any individual call is guaranteed to be cheap.

| Operation | `ArrayList` | `LinkedList` |
|---|---|---|
| Read or replace at index `i` | `O(1)` | Starts at the nearer end; up to `O(n)` |
| Append at the tail | Amortized `O(1)`; a growth call can be `O(n)` | `O(1)` link work plus one node allocation |
| Insert or remove at the front | `O(n)` to move references | `O(1)` link work |
| Insert or remove at an arbitrary interior index | Find the slot directly, then shift the tail; up to `O(n)` | Find the node, then change a fixed number of links; up to `O(n)` |
| Insert or remove with an already positioned list iterator | Up to `O(n)` to shift the tail | `O(1)` link work; insertion allocates a node |
| Walk the whole list with an iterator | `O(n)` | `O(n)` |

An **iterator** is an object that remembers where it is during a walk through a collection. A **list iterator** can also walk backward and insert at its cursor. When allowed, `remove()` and `set()` act on the element last returned by `next()` or `previous()`. “Already positioned” matters: creating a `LinkedList` iterator at an arbitrary interior index includes the cost of finding that starting point. Creating one at the beginning and walking forward once does not repeatedly pay that search cost.

For a five-element list, none of these costs should drive the design. At 50,000 elements, ask what your request actually does: read by index, traverse in order, append, or edit an interior position it has already reached. Then count how often it does each one.

**Key points**
- Separate the cost of finding a position from the cost of changing it.
- `ArrayList` makes indexed access cheap; `LinkedList` makes local link changes cheap.
- A constant-time link change does not make an arbitrary indexed edit constant-time.

## Write the Loop for the Workload

Start with the read path. The first method below works correctly, but it asks the list to find every index independently. The second asks for the next element each time. It works well whether the caller passes an `ArrayList` or a `LinkedList`.

```java
package com.example.collections;

import java.util.ArrayList;
import java.util.List;

public final class ShipmentLabels {
    private ShipmentLabels() {
    }

    public static List<String> labelsByIndex(List<String> shipmentIds) {
        var labels = new ArrayList<String>(shipmentIds.size());
        for (int index = 0; index < shipmentIds.size(); index++) {
            labels.add("Shipment " + shipmentIds.get(index)); // Searches again on a LinkedList.
        }
        return labels;
    }

    public static List<String> labelsInOrder(List<String> shipmentIds) {
        var labels = new ArrayList<String>(shipmentIds.size());
        for (String shipmentId : shipmentIds) { // Advances one iterator.
            labels.add("Shipment " + shipmentId);
        }
        return labels;
    }
}
```

For a `LinkedList`, starting from the nearer end helps each indexed read, but it does not save the loop. The indices in the middle half of the list are still far from both ends. There are proportionally many such indices, each requiring proportionally many link steps. That makes the total `O(n²)`: doubling the input can roughly quadruple the link-traversal work. The enhanced `for` loop instead follows each forward link at most once.

Now consider inserting a marker before every ID selected for review. The first method below is a reasonable-looking in-place edit: it skips past the inserted marker and the ID so that it does not process either again. On an `ArrayList`, however, each insertion moves the remaining suffix, meaning the elements after the insertion point. On a `LinkedList`, both the indexed read and the indexed insertion can search for a position.

```java
package com.example.collections;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;

public final class ReviewManifest {
    private static final String REVIEW = "[REVIEW]";

    private ReviewManifest() {
    }

    public static void insertByIndex(List<String> shipmentIds, Set<String> reviewIds) {
        int index = 0;
        while (index < shipmentIds.size()) {
            if (reviewIds.contains(shipmentIds.get(index))) {
                shipmentIds.add(index, REVIEW); // Insert before the matched ID.
                index++;
            }
            index++;
        }
    }

    public static List<String> copyWithMarkers(
            List<String> shipmentIds, Set<String> reviewIds) {
        var manifest = new ArrayList<String>(shipmentIds.size());
        for (String shipmentId : shipmentIds) {
            if (reviewIds.contains(shipmentId)) {
                manifest.add(REVIEW); // Append instead of shifting an existing suffix.
            }
            manifest.add(shipmentId);
        }
        return manifest;
    }
}
```

If the input list contains `S-10`, `S-11`, `S-12` and supports indexed insertion, both methods produce `[S-10, [REVIEW], S-11, S-12]` when the review set contains `S-11`. The difference is what they change: `insertByIndex` mutates its input, while `copyWithMarkers` leaves the input alone. The copy makes one membership check per input ID and uses amortized constant-time appends. Measure or reason about the membership check separately; these list costs do not imply that every `Set` implementation has the same lookup cost.

The constructor in `copyWithMarkers` reserves room for the original IDs, a lower bound on the final number of entries. If there are markers, the list can grow. If you already know an exact output count, reserve that count instead. Do not add an expensive preliminary pass just to avoid growth without first checking whether growth matters.

```mermaid
flowchart TD
    A["Shipment IDs"] --> B["Next ID"]
    B -->|No ID remains| F["Completed manifest"]
    B -->|ID available| C["Review membership"]
    C -->|Match| D["Append marker"]
    C -->|No match| E["Append ID"]
    D --> E
    E --> B
```
1. `Shipment IDs` supply the input in existing list order. `Next ID` asks the iterator whether any input remains.
2. If no ID remains, `Completed manifest` is ready to return. Otherwise, `Review membership` checks the current ID against the review set.
3. On a match, `Append marker` writes `[REVIEW]` to the end of the output, and then `Append ID` writes the ID after it.
4. On no match, `Append ID` writes only the ID.
5. `Append ID` returns control to `Next ID`. No prior output entry has to move just to make room at the current position.

Sometimes you cannot return a replacement. If a component owns a mutable `LinkedList` and must keep that same list object, a positioned iterator gives you a useful way to edit it during the walk:

```java
package com.example.collections;

import java.util.LinkedList;
import java.util.Set;

public final class InPlaceReview {
    private InPlaceReview() {
    }

    public static void insertMarkers(
            LinkedList<String> shipmentIds, Set<String> reviewIds) {
        var cursor = shipmentIds.listIterator();
        while (cursor.hasNext()) {
            String shipmentId = cursor.next();
            if (reviewIds.contains(shipmentId)) {
                cursor.previous();
                cursor.add("[REVIEW]"); // Insert before the ID at the cursor.
                cursor.next();
            }
        }
    }
}
```

Think of the cursor as a gap between elements. After `next()`, the gap is just after the returned ID. `previous()` moves it back before that same ID. `add()` inserts at the gap and leaves the cursor after the marker but still before the ID. The second `next()` consumes the ID again without rechecking it. The method makes one forward pass with bounded extra work per match, and no operation searches from the head or tail again.

**Key points**
- Use enhanced `for` for an ordered walk over a `List` of unknown implementation.
- When you can return a new list, appending transformed output avoids repeated interior edits.
- Use a positioned list iterator for in-place linked-list edits; move the cursor deliberately.

## Under the Hood

A useful mental model has three parts: construction prepares the container, a read finds the element, and a write updates the representation. These lists are JDK classes. They do not start a worker thread, defer an edit, or warm up a data structure in the background. The calling thread performs the read, copy, traversal, or link change before the method returns.

### Construction and Array Growth

In Java 25, the no-argument `ArrayList` constructor starts with a shared empty array marker. The first ordinary append on that default-constructed list creates a backing array with room for ten references. That is a detail of this implementation, not a reason to write code that depends on ten. The positive-capacity constructor used in `copyWithMarkers` allocates the requested array immediately, while the list size is still zero.

The `ArrayList` fields that matter here are `elementData`, the backing `Object[]`, and `size`, the number of occupied slots. In `get(index)`, `ArrayList` checks the index against the size and reads the corresponding slot. It does not count elements from the start. For append, `add(element)` can write to the next slot as long as `size` is below the array length. When there is no room, it calls `grow()` before recording the new element.

```mermaid
sequenceDiagram
    participant C as Caller
    participant A as ArrayList
    participant R as Arrays
    C->>A: add marker
    A->>A: Check remaining capacity
    opt Backing array is full
        A->>A: grow
        A->>R: copyOf with larger length
        R-->>A: New backing array
    end
    A->>A: Store reference and increase size
    A-->>C: Return true
```
1. `Caller` invokes `add marker` on `ArrayList` to append an element.
2. `ArrayList` checks remaining capacity by comparing the size with the backing array length. With room available, it skips the growth branch.
3. In `Backing array is full`, `ArrayList` calls `grow`. For the full, already allocated array shown here, `grow` asks `Arrays.copyOf` for a larger array.
4. `Arrays` returns `New backing array` with the existing references copied in order. `ArrayList` adopts it. The referenced objects are not cloned.
5. `ArrayList` stores the marker reference at the old size and increases the size by one. It returns `true` to `Caller` because the append succeeded.

In the normal growth path, the implementation prefers an increase of about half the old capacity, subject to the required minimum and array-size limits. Reserving spare capacity costs memory, but it means the next append usually does not copy the list again. Over a sequence of appends starting with an empty list, the total number of references copied during growth is at most linear in the number appended. That is why appending is amortized `O(1)`, even though the call that crosses a capacity boundary can be much more expensive than its neighbors.

An interior edit adds a separate cost. In `add(index, element)`, moving the suffix one slot to the right uses `System.arraycopy` before the new element is stored. If the backing array was full, a single call can first copy the array to grow it and then shift the suffix. Removing from the interior shifts the suffix left and clears the vacated last slot so that it no longer holds a reference to an element. Removing elements does not by itself shrink the backing array.

### Node Traversal and Local Edits

An empty `LinkedList` starts with no nodes. Its `first` and `last` fields are `null`. Each `LinkedList.Node` contains an `item` reference and two links, `prev` and `next`. Appending calls `linkLast`, which creates a node, makes it the new last node, and links the previous tail to it. When the list was empty, the new node becomes both first and last.

`LinkedList.get(index)` checks that the index names an existing element, then calls `node(index)`. That helper compares the index with the midpoint and walks forward from `first` or backward from `last`. A read near either end follows few links. A middle read follows many, and each step needs the previous step’s result to know which node to read next. There is no direct slot calculation as there is with an array.

An indexed insertion before an existing element also calls `node(index)`, then passes the located node to `linkBefore`. Inserting at `size()` is different: that index identifies the gap after the last element, so `add(index, element)` takes the `linkLast` path instead. This is why inserting near the tail can be cheap without making arbitrary indexed insertion cheap.

```mermaid
sequenceDiagram
    participant C as Caller
    participant I as ListItr
    participant L as LinkedList
    C->>I: add marker at cursor
    I->>I: Check modification count
    alt Next node exists
        I->>L: linkBefore marker and next node
        L->>L: Allocate node and adjust links
    else Cursor is after last node
        I->>L: linkLast marker
        L->>L: Allocate node and update tail
    end
    I->>I: Update cursor bookkeeping
    I-->>C: Return from add
```
1. `Caller` asks `ListItr`, `LinkedList`’s list-iterator implementation, to `add marker at cursor`. The iterator already has a reference to the next node if one exists.
2. `ListItr` checks the modification count. This counter tracks changes to the list’s structure; a mismatch signals that the iterator may no longer describe the current list.
3. If `Next node exists`, `ListItr` calls `LinkedList.linkBefore` with the marker and that node. `LinkedList` allocates a node and joins the predecessor, new node, and successor, updating `first` instead of a predecessor link when inserting at the front.
4. If `Cursor is after last node`, `ListItr` calls `LinkedList.linkLast`. `LinkedList` allocates a node and updates the tail; for an empty list it also sets `first`.
5. In either branch, `LinkedList` updates its size and modification count. `ListItr` updates its own cursor bookkeeping, including its expected modification count, and returns to `Caller`. It has not searched by index.

The iterator’s counter check is **fail-fast**: it can report an unexpected structural change with `ConcurrentModificationException` rather than continue with an invalid position. This can also happen on one thread, for example if you call `list.add()` while walking the same list with an iterator. The check is not a lock and is not a guarantee that a data race will be detected.

### See It Yourself

In a Java 25 debugger with JDK sources attached, step into `ArrayList.grow()` and `LinkedList.node(int)`. To see the iterator path, also set a breakpoint in `LinkedList.linkBefore`. Use the following program to make the paths easy to distinguish:

```java
package com.example.collections;

import java.util.ArrayList;
import java.util.LinkedList;
import java.util.List;

public final class ListProbe {
    private ListProbe() {
    }

    public static void main(String[] args) {
        var array = new ArrayList<String>(2);
        array.add("S-10");
        array.add("S-11");
        array.add("S-12"); // A full backing array must grow.

        var linked = new LinkedList<>(List.of("S-10", "S-11", "S-12", "S-13", "S-14"));
        System.out.println(linked.get(2)); // At this midpoint tie, node starts from the tail.

        var cursor = linked.listIterator();
        cursor.next();
        cursor.add("[REVIEW]"); // linkBefore uses the cursor's next node.
        System.out.println(linked);
    }
}
```

At `grow()`, inspect the old backing length of `2` and the `size` of `2`. After `add` returns, the size is `3`, and the first two references are still in the same order. At `node(int)`, step through the link traversal for `get(2)`. At `linkBefore`, inspect the successor `S-11`; the iterator already holds its node. The program prints `S-12` and then `[S-10, [REVIEW], S-11, S-12, S-13, S-14]`.

**Key points**
- `ArrayList` reads a checked array slot; `LinkedList` walks from an end for indexed access.
- Array growth copies references; interior array edits can shift references even without growth.
- A `LinkedList` iterator already holds the next node, so a local insertion does not call `node(int)`.

## Costs That Show Up Under Load

Two `O(n)` traversals can use the processor and memory differently. The slots of an `ArrayList` lie next to each other, so the processor can often read several references from a single transfer into its cache, the small, fast memory near the processor. The referenced shipment objects can still live elsewhere. A `LinkedList` walk also reads one node per element, and the address of the next node arrives only after reading the current one. The nodes need not be adjacent in memory.

Memory costs differ too. An `ArrayList` has unused slots when it reserves more room than it currently needs. A `LinkedList` has a separate node object and extra links per entry. That means more objects for the JVM to allocate and more references for its garbage collector to consider. Do not attach a universal byte count to either layout. Reference size, object headers, and alignment depend on the JVM configuration.

```mermaid
flowchart TD
    A["Concurrent large batches"] --> B["ArrayList growth"]
    A --> C["LinkedList insertion"]
    B --> D["Old array and new array coexist"]
    C --> E["One new node per entry"]
    D --> H["Higher temporary heap usage"]
    B --> F["Higher allocation rate"]
    E --> F
    H --> G["Watch request latency and allocation"]
    F --> G
```
1. `Concurrent large batches` means several requests build their own manifests at the same time. Even without sharing a list, their memory demands can overlap.
2. An append can trigger `ArrayList growth`. `Old array and new array coexist` during copying, which temporarily raises heap usage. The old array takes up heap space until it is reclaimed.
3. Each `LinkedList insertion` allocates `One new node per entry`. The allocation is smaller than replacing a large array, but it happens on every insertion.
4. Allocating replacement arrays or new nodes can raise the allocation rate. That is distinct from the temporary heap usage of keeping both arrays during the copy.
5. `Watch request latency and allocation` means checking whether these costs coincide with slow requests instead of assuming that every slowdown is caused by the list.

Watch **tail latency**, the experience of the slowest portion of requests, as well as typical latency. For instance, the 99th percentile describes the time at or below which about 99 percent of requests complete. An average can look steady while batches that cross an array growth boundary take longer. Likewise, individually cheap node insertions can be an expensive allocation source across many requests. To investigate a Java service, you can start a Java Flight Recorder recording, which captures JVM events, while reproducing a representative workload:

```bash
jcmd -l
jcmd "$PID" JFR.start name=manifests settings=profile duration=60s filename=manifests.jfr
```

Set `PID` to the Java process ID reported by `jcmd -l` and use a target process you can attach to. Run the same request mix with both implementations. Compare recorded allocation samples and garbage collection activity with the service’s request timings. An allocation sample is evidence of where memory goes, not an exact count of every object. Also compare the final number of output entries: producing fewer entries is not an equivalent workload.

A bounded, credible size estimate can reduce array growth. A client-provided number is not such an estimate until you validate it: `new ArrayList<>(requestedCount)` reserves memory up front, even if only three IDs arrive. For a large batch you cannot afford to hold twice, a copy is not automatically the right answer either. If the consumer can take entries in order without revisiting them, sending each result as it is produced can eliminate the output list altogether.

**Key points**
- Array slots are adjacent; linked nodes add objects and indirect reads.
- A growth copy and a stream of node allocations stress memory in different ways.
- Measure latency and allocation with realistic batch sizes and concurrency.
- Reserve capacity from a trusted estimate, not an unchecked request parameter.

## What ArrayList vs LinkedList Is NOT

```mermaid
flowchart TD
    A["Choose by required operation"] --> B["Indexed page reads"]
    A --> C["Work at both ends"]
    A --> D["Concurrent mutation"]
    B --> E["ArrayList"]
    C --> F["ArrayDeque for non-null local work"]
    D --> G["Design ownership or synchronization"]
```
1. `Choose by required operation` starts with what the caller must do, not the name of a collection class.
2. `Indexed page reads` need numbered positions, so `ArrayList` avoids walking links for each read.
3. `Work at both ends` needs head and tail operations, not index operations. `ArrayDeque for non-null local work` is a good default when one request owns the queue and entries are non-null.
4. `Concurrent mutation` means threads can access shared state while at least one changes it. `Design ownership or synchronization` asks who can read or write that state and how those operations are coordinated before you pick a container.

### Not a Rule That Insertion Favors LinkedList

The question is not whether insertion occurs; it is where and how often. Appending a batch to an `ArrayList` requires no suffix shifts. An occasional interior insert into a small array may be simpler and faster than maintaining a chain of nodes. A `LinkedList` earns consideration when you must retain one mutable list and already have a cursor doing many local edits. Replacing indexed insertion with cursor-based insertion is what changes the cost.

### Not a Reason to Use a List as a Queue

A **deque** is a double-ended queue: it lets you add or remove at either end. If a worker only schedules IDs at the tail and takes the oldest ID from the head, a `Deque` expresses that need without inviting callers to ask for index `700`. `ArrayDeque` keeps references in a resizable array and reuses slots as its head and tail move. Removing the head does not shift the remaining entries. It rejects `null`, so a `null` result from `pollFirst()` unambiguously means the deque is empty.

```java
package com.example.collections;

import java.util.ArrayDeque;
import java.util.Deque;

public final class PendingShipments {
    private final Deque<String> pending = new ArrayDeque<>();

    public void schedule(String shipmentId) {
        pending.addLast(shipmentId);
    }

    public String takeNextOrNull() {
        return pending.pollFirst(); // Remove the head without shifting a list.
    }
}
```

`LinkedList` also implements `Deque`, but local queue work alone does not justify one allocation per entry. Start with `ArrayDeque` for this case. Keep it local as shown by the intended ownership: this class does not coordinate calls from different threads.

### Not a Concurrency Strategy

Neither `ArrayList` nor `LinkedList` makes shared mutation safe. For a request-local manifest, keep the mutable list on the request’s side of the ownership boundary. If several threads need to read a completed manifest, make a snapshot with `List.copyOf` when the elements are non-null, and hand it off through a thread-safe mechanism. `List.copyOf` makes the list unmodifiable; it does not freeze mutable element objects. Shipment IDs are strings, so they do not introduce that extra concern.

If threads need to update the same list, a synchronization plan must cover the whole operation. “Check size, then remove an element” is two steps that can be separated by another thread’s update. An iterator’s fail-fast check cannot make that sequence indivisible. Choose a collection with a documented operation that matches your coordination need, or guard the sequence with an appropriate lock.

**Key points**
- Prefer `ArrayList` until the workload demonstrates a reason to choose differently.
- Use `Deque` and typically `ArrayDeque` for local non-null work at the ends.
- Decide who owns mutable state; fail-fast checks do not make it thread-safe.

## Putting It All Together

Return to the shipping endpoint. It needs a forward pass to add review markers, then a page assembled from numbered positions. The natural fit is `ReviewManifest.copyWithMarkers`, followed by indexed reads of its `ArrayList` result. The output grows by appending, and each page read addresses a slot directly. There is no reason to make the response path traverse linked nodes.

```mermaid
flowchart LR
    A["Loaded shipment IDs"] --> B["One forward pass"]
    B --> C["Append to ArrayList"]
    C --> D["Read requested page"]
    D --> E["Independent page copy"]
```
1. `Loaded shipment IDs` are the input in shipment order. The transformation does not require indexed access to that input.
2. `One forward pass` visits each ID and checks whether it needs review.
3. `Append to ArrayList` writes the marker when needed and then the ID. Earlier output stays in place except when capacity growth copies its references.
4. `Read requested page` uses the completed manifest’s size to bound the page and retrieves only the requested positions.
5. `Independent page copy` lets the response keep its page without retaining a view backed by the entire manifest.

```java
package com.example.collections;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;

public final class ShipmentPages {
    private ShipmentPages() {
    }

    public static List<String> reviewPage(
            List<String> shipmentIds, Set<String> reviewIds, int offset, int limit) {
        if (offset < 0 || limit < 0) {
            throw new IllegalArgumentException("Offset and limit must be non-negative");
        }
        if (limit == 0) {
            return List.of();
        }

        List<String> manifest = ReviewManifest.copyWithMarkers(shipmentIds, reviewIds);
        if (offset >= manifest.size()) {
            return List.of();
        }

        int pageSize = Math.min(limit, manifest.size() - offset);
        var page = new ArrayList<String>(pageSize);
        for (int position = offset; position < offset + pageSize; position++) {
            page.add(manifest.get(position)); // Read only the requested positions.
        }
        return page;
    }
}
```

For `S-10`, `S-11`, `S-12` with `S-11` selected for review, `offset = 1` and `limit = 2` produce `[[REVIEW], S-11]`. Here the offset counts output entries, including markers. The code clamps the page size before adding it to the offset, so a large limit cannot overflow that addition. The independent page also avoids returning a `subList` view, which would keep the backing list reachable.

This version still builds the full manifest. That is useful when you need several pages from a single transformation or other code needs the full result. If a request only ever returns one page and does not need a total count, you can instead count emitted entries while walking the input, collect only entries in the requested range, and stop once the page is full. That removes an entire allocation rather than tuning its growth.

Choose `LinkedList` when your measurements and API constraints point to an owned list that must be edited repeatedly at a position you already hold. Choose `ArrayList` for the shipping endpoint because the work is append-then-read. In both cases, the deciding factor is how the code reaches the place where it does the work.

**Key points**
- Match the container to the access pattern you can name in the request path.
- For transform-then-page workloads, append once and use indexed reads on the result.
- If only a page is needed, consider not building the full result at all.
