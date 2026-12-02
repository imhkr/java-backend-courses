# Iterators and Fail-Fast Behaviour

A Java order service loads a list of reservations and removes the ones whose holds have expired. In a test with one expired reservation, the code throws `ConcurrentModificationException`. In a test with an expired reservation followed by an active one, almost the same code finishes without throwing and never checks the active reservation.

Both tests run on one thread. The exception name sends you looking for a second thread, but the loop itself is the problem: it walks the list with one object and removes elements through another.

That walking object is an iterator. It keeps track of where to read next. When you remove an element directly from an `ArrayList`, the list shifts later elements to fill the gap, but it does not move the iterator’s reading position to match.

The fix depends on what you need. For a simple filter, let the list handle traversal and removal together. If you need to inspect each reservation and decide whether to remove that exact occurrence, use the iterator’s own removal operation.

**A fail-fast iterator walks a collection and checks for structural changes it did not coordinate, throwing `ConcurrentModificationException` when it detects one.**

## One Cursor, One Way to Remove

An `Iterable<E>` is a source that can supply an `Iterator<E>` through its `iterator()` method. A `List<E>` is iterable. An iterator is one traversal, not a copy of the list: its *cursor* is the position from which it will read next. Asking the list for another iterator gives you a separate traversal with its own cursor.

Call `hasNext()` to ask whether the traversal has another element. Call `next()` to return that element and advance. At normal exhaustion, `next()` throws `NoSuchElementException`. An invalidated fail-fast iterator can throw `ConcurrentModificationException` instead. You do not need to call `hasNext()` before each `next()` if you already know an element exists, but a loop normally uses it to decide when to stop.

`Iterator.remove()` is optional: some iterators do not support removal and throw `UnsupportedOperationException`. In a traversal driven by `next()`, a supported `remove()` removes the element returned by the most recent successful `next()`, not the element waiting at the cursor. In that traversal, calling `remove()` before the first successful `next()`, or twice after the same `next()`, throws `IllegalStateException` on an `ArrayList` iterator. The `Iterator` contract leaves removal after `forEachRemaining()` unspecified.

```mermaid
flowchart TD
    Start["Create iterator"] --> Check["hasNext"]
    Check -->|"Yes"| Read["next"]
    Check -->|"No"| Done["Finish"]
    Read --> Decision["Has this hold expired?"]
    Decision -->|"Yes"| Remove["Iterator remove"]
    Decision -->|"No"| Keep["Keep reservation"]
    Remove --> Check
    Keep --> Check
```
1. **Create iterator** starts a traversal of the list and sends control to **hasNext**.
2. **hasNext** sends a **Yes** to **next** so the loop can read another element. A **No** sends control to **Finish** without another read.
3. **next** returns a reservation and advances the cursor. **Has this hold expired?** tests the returned reservation against the cutoff.
4. A **Yes** goes to **Iterator remove**, which deletes that occurrence and repairs the cursor before returning to **hasNext**.
5. A **No** goes to **Keep reservation**, which leaves the list unchanged and returns to **hasNext** with the cursor already advanced.

For an `ArrayList`, removing an element is a *structural modification*: it changes the list’s size and may shift the indexes of later elements. Adding an element is structural too. By contrast, replacing an element at an existing index with `set(index, value)` does not shift indexes and does not count as a structural change for `ArrayList`. That distinction describes this implementation’s iterator checks; it does not grant permission to write to the list from another thread.

Here is the domain type used throughout the lesson. A hold expires at its deadline, not one instant after it. The caller supplies the cutoff so all reservations in one pass are tested against the same instant.

```java
package com.example.reservations;

import java.time.Instant;

public record Reservation(String id, Instant holdUntil) {
    public boolean expiredAt(Instant cutoff) {
        return !holdUntil.isAfter(cutoff);
    }
}
```

A `for` loop of the form `for (Reservation reservation : reservations)` is called an *enhanced `for` loop*. For a list, it obtains an iterator even though the source code does not name one. That is why the direct removal in this example interferes with the traversal.

```java
package com.example.reservations;

import java.time.Instant;
import java.util.List;

public final class DirectRemoval {
    public static void discardExpired(List<Reservation> reservations, Instant cutoff) {
        for (Reservation reservation : reservations) {
            if (reservation.expiredAt(cutoff)) {
                reservations.remove(reservation); // Bypasses the loop's iterator.
            }
        }
    }
}
```

There is a second mismatch: `remove(Object)` on a list removes the first equal occurrence, which need not be the occurrence the loop just visited. `Iterator.remove()` uses the position the iterator recorded. That difference matters when the list can contain equal objects or the same object more than once.

**Key points**
- An iterator represents one traversal and tracks where to read next.
- Enhanced `for` over a list uses an iterator even when you cannot see it.
- Use a supported `Iterator.remove()` to remove the exact occurrence returned by `next()`.

## Choose the Operation That Matches the Job

If the whole job is “discard every expired reservation,” use `removeIf`. It takes a *predicate*, a function that answers yes or no for each element, and removes elements for which the answer is yes. The method returns whether it removed anything, not how many elements it removed.

Use an explicit iterator when the traversal has more to do than filter. For example, you might need to collect the IDs of the reservations you actually removed. Keeping that work in the loop makes it clear that you record the ID after a successful removal. It also keeps the predicate in the simpler version free of side effects.

```mermaid
flowchart TD
    Job["Remove expired holds"] --> Change["May change the input?"]
    Change -->|"No"| Copy["Make a mutable copy"]
    Copy --> Work["Only need to filter?"]
    Change -->|"Yes"| Work
    Work -->|"Yes"| Filter["Use removeIf"]
    Work -->|"No"| Iterate["Use an explicit iterator"]
```
1. **Remove expired holds** starts with **May change the input?** because the caller may need the original list, or the input may not support removal.
2. A **No** goes to **Make a mutable copy**. Use that copy as the removal target.
3. A **Yes** keeps the input as the removal target. Either way, the next question is **Only need to filter?**
4. A **Yes** goes to **Use removeIf** on the chosen list. A **No** goes to **Use an explicit iterator** over that list, so your code can act on each successful removal.

```java
package com.example.reservations;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;

public final class ReservationCleanup {
    public static boolean discardExpired(
            ArrayList<Reservation> reservations, Instant cutoff) {
        return reservations.removeIf(reservation -> reservation.expiredAt(cutoff));
    }

    public static List<String> discardExpiredAndCollectIds(
            ArrayList<Reservation> reservations, Instant cutoff) {
        var removedIds = new ArrayList<String>();
        Iterator<Reservation> cursor = reservations.iterator();

        while (cursor.hasNext()) {
            Reservation reservation = cursor.next();
            if (reservation.expiredAt(cutoff)) {
                cursor.remove(); // Removes the occurrence returned by next().
                removedIds.add(reservation.id());
            }
        }

        return removedIds;
    }

    public static List<Reservation> activeCopy(
            List<Reservation> reservations, Instant cutoff) {
        var active = new ArrayList<>(reservations);
        active.removeIf(reservation -> reservation.expiredAt(cutoff));
        return active;
    }
}
```

The two in-place methods take `ArrayList` to make the example’s mutability and implementation assumptions explicit. A variable declared as `List` could refer to a mutable `ArrayList` or an unmodifiable list from `List.of`. The interface alone does not promise that removal is supported. `activeCopy` only reads its input, so it works with either, provided the input is safe to copy while this method runs.

The copy is *shallow*: it has new storage for the list entries but still refers to the same reservation objects. That is enough here because the record holds an immutable `String` and an immutable `Instant`. Copying a list of mutable objects would not isolate changes made to those objects.

On an `ArrayList`, repeated iterator removal has a cost. Remove an early element and the remaining array entries shift left. Remove many early elements and some entries shift again and again. In the worst case, the total work grows quadratically with the list size. `ArrayList.removeIf` instead identifies the matching positions and compacts the surviving entries in bulk, avoiding a separate tail shift for every match. An arbitrary `List` implementation need not use that algorithm.

Keep external actions, such as publishing a cancellation event, out of the removal predicate. A successful predicate evaluation is a decision to remove, not confirmation that the list changed or that the rest of the operation succeeded. If an event you publish is part of a larger service operation, decide separately how that operation handles partial failure.

**Key points**
- Use `removeIf` for a filter; use an iterator when you need to act on each successful removal.
- Copy first when the caller needs the original list and the source can be copied safely.
- On `ArrayList`, bulk removal avoids repeated array shifts when many elements match.

## Under the Hood

Start with an enhanced `for` over an `ArrayList`. The compiler translates the list form of the loop into calls to `iterator()`, `hasNext()`, and `next()`. It does not examine the body and rewrite `reservations.remove(reservation)` into a call on that iterator. Those remain calls on different objects.

At runtime, OpenJDK’s `ArrayList` keeps references in an array, tracks the number of live entries in `size`, and inherits a modification counter named `modCount` from `AbstractList`. An `ArrayList` object and its storage exist independently of any traversal. Calling `iterator()` creates an `ArrayList.Itr` with a `cursor` initially at `0`, a `lastRet` initially at `-1` to indicate that no element has been returned, and an `expectedModCount` copied from the list’s current `modCount`. Every iterator has its own copy of that counter and its own positions. None is registered for change notifications.

```mermaid
sequenceDiagram
    participant LoopP as Loop
    participant List as List
    participant Itr as Itr
    LoopP->>List: iterator
    List-->>LoopP: new Itr
    LoopP->>Itr: hasNext
    Itr-->>LoopP: true
    LoopP->>Itr: next
    Note over Itr: After checks, set cursor to 1, then lastRet to 0
    Itr-->>LoopP: R-17
    LoopP->>Itr: remove
    Itr->>List: remove at lastRet
    List-->>Itr: removal complete
    Itr-->>LoopP: cursor repaired
    LoopP->>Itr: hasNext
    Itr-->>LoopP: false
```
1. **Loop** calls `iterator()` on **List**, an `ArrayList` containing just `R-17`. **List** returns a new **Itr** that records the current modification count.
2. **Loop** calls `hasNext()` on **Itr**. **Itr** returns `true` because its cursor is `0` and the list size is `1`.
3. **Loop** calls `next()`. **Itr** checks the modification count and bounds, advances the cursor to `1`, then assigns `0` to `lastRet` as it indexes the array to return `R-17`.
4. **Loop** decides that `R-17` has expired and calls `remove()` on **Itr**. **Itr** checks that a last-returned position exists and that the count still matches, then asks **List** to remove the element at `lastRet`.
5. **List** removes the entry, updates its size and modification count, and returns control to **Itr**. **Itr** resets the cursor to the removed position, clears `lastRet`, and copies the new count before returning to **Loop**.
6. **Loop** calls `hasNext()` again. **Itr** returns `false` because the repaired cursor and the new list size are both `0`.

The counter check is in `ArrayList.Itr.checkForComodification()`. In an ordinary `next()` call it runs before the bounds check and before reading the element. If `modCount` differs from `expectedModCount`, the method throws `ConcurrentModificationException`. If the counters match but the cursor is at the end, `next()` throws `NoSuchElementException` instead. The modification check is cheap: it compares two integers rather than scanning the list for changes.

On successful iterator removal, the list updates its storage as it would for a direct indexed removal. It shifts any trailing entries left and clears the array slot that is no longer in use. The cursor must move back to the removed index because the next unread element, if any, just shifted into that position. Updating `expectedModCount` alone would prevent the count check from throwing, but the stale cursor could skip an unread element. If the removed element was the last one, the cursor would be greater than the new size: `hasNext()` would report `true`, and `next()` would throw `NoSuchElementException`. Moving the cursor alone would find the correct position but leave the next check seeing an unexpected count.

Direct removal only performs the list half of this work. It changes `size` and `modCount` but leaves the iterator’s fields untouched. The surprise is that `ArrayList.Itr.hasNext()` compares `cursor` with `size` using `!=`; it does not compare the modification counts. For `[R-17, R-18]`, after `next()` visits `R-17`, the cursor is `1`. Directly removing `R-17` moves `R-18` to index `0` and reduces the size to `1`. Now `hasNext()` is false. The loop never reaches the check in `next()`, so it silently skips `R-18`.

For a list containing just `[R-17]`, the cursor is still `1` after the visit, but direct removal changes the size to `0`. Here `hasNext()` is true because `1 != 0`. The following `next()` detects the changed count and throws. The same bug produces two outcomes because the check is at a particular point in the call sequence, not on every operation.

Everything in this trace runs on the thread that calls the loop. The iterator creates no worker, takes no lock, and does not wait for a writer. The counters explain what that thread observes in this example. They are not a memory-visibility guarantee when two threads use the list.

### See It Yourself

Run this probe or step through it in a debugger. The first case puts the cursor exactly at the new size. The second invokes `next()` after the direct removal and reaches the modification check.

```java
package com.example.reservations;

import java.time.Instant;
import java.util.ArrayList;
import java.util.ConcurrentModificationException;
import java.util.List;

public final class IteratorProbe {
    public static void main(String[] args) {
        var expired = new Reservation("R-17", Instant.EPOCH);
        var active = new Reservation("R-18", Instant.EPOCH.plusSeconds(60));

        var pair = new ArrayList<>(List.of(expired, active));
        var pairCursor = pair.iterator();
        System.out.println("Visited " + pairCursor.next().id());
        pair.remove(expired); // Changes the size without moving pairCursor.
        System.out.println("Has next: " + pairCursor.hasNext());
        System.out.println("Remaining: " + pair.getFirst().id());

        var single = new ArrayList<>(List.of(expired));
        var singleCursor = single.iterator();
        singleCursor.next();
        single.remove(expired); // Leaves the modification counts different.
        try {
            singleCursor.next();
        } catch (ConcurrentModificationException exception) {
            System.out.println(exception.getClass().getSimpleName());
        }
    }
}
```

```text
Visited R-17
Has next: false
Remaining: R-18
ConcurrentModificationException
```

With OpenJDK sources attached, set breakpoints in `ArrayList.Itr.hasNext()`, `ArrayList.Itr.next()`, and `ArrayList.Itr.checkForComodification()`. Watch `cursor` and `size` in the first case, then compare `modCount` and `expectedModCount` in the second. To watch the repaired path, step into `cursor.remove()` in `ReservationCleanup.discardExpiredAndCollectIds` and inspect those fields again after the call returns.

**Key points**
- `ArrayList.Itr` keeps its own cursor, last-returned index, and expected modification count.
- Iterator removal repairs both the cursor and the expected count.
- `ArrayList.Itr.hasNext()` does not check the count, so direct removal can end a loop without an exception.

## Production: Decide Who Owns the List

The first production question is not “How do I avoid this exception?” It is “Who can change this list while I am reading it?” A list created and used by one request thread is *thread-confined*: no other thread can access it during that work. A list kept in a shared service field and also changed by a scheduled cleanup job is not thread-confined. Using `Iterator.remove()` in the job does not make request-side iteration safe.

If several threads must read and change the same `ArrayList`, one option is to guard all access with the same lock, a mechanism that admits one thread at a time to the protected code. Protecting only the call to `iterator()` is not enough. The reader still needs protection during `hasNext()`, `next()`, and any removal, and the writer must use the same lock.

```mermaid
flowchart TD
    Source["Reservation list"] --> Owner["One thread owns it?"]
    Owner -->|"Yes"| Local["Traverse directly"]
    Owner -->|"No"| Guard["Take the shared lock"]
    Guard --> Copy["Copy the list"]
    Copy --> Release["Release the lock"]
    Release --> Read["Traverse the copy"]
```
1. **Reservation list** is the collection to read. **One thread owns it?** asks whether another thread can reach it during the traversal.
2. A **Yes** goes to **Traverse directly** because no other thread can interfere. Changes made by the traversal itself still need to follow the iterator rules.
3. A **No** goes to **Take the shared lock** in this design. Every other access to the shared list uses that same lock.
4. **Copy the list** makes a separate set of list entries while writers are excluded.
5. **Release the lock** lets writers update the original again. **Traverse the copy** reads the captured entries without keeping writers blocked.

That copy is a *snapshot*: it represents which reservations were in the list when it was copied. It does not promise that a reservation displayed to a client is still active by the time the client acts. If a later operation needs the current answer, check the live state again at the point of that operation.

```java
package com.example.reservations;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;

public final class SharedReservationRegister {
    private final Object lock = new Object();
    private final ArrayList<Reservation> reservations = new ArrayList<>();

    public void add(Reservation reservation) {
        synchronized (lock) {
            reservations.add(java.util.Objects.requireNonNull(reservation, "reservation"));
        }
    }

    public boolean discardExpired(Instant cutoff) {
        synchronized (lock) {
            return reservations.removeIf(reservation -> reservation.expiredAt(cutoff));
        }
    }

    public List<Reservation> snapshot() {
        synchronized (lock) {
            return List.copyOf(reservations); // Read the source while writers are excluded.
        }
    }
}
```

`List.copyOf` returns an unmodifiable list and does not accept null elements. This register is meant to store non-null reservations; if it is called from an unchecked boundary, reject null at insertion rather than discovering it during a snapshot. The lock only protects the state because the backing list is private and never returned. It would not help if another method exposed the list and a caller mutated it directly.

Under load, copying a large list holds the lock while copying and allocates storage for the snapshot. A long lock-held traversal can delay writers even more, especially if the loop performs a database call or sends a message. Copying gives you somewhere to do that slower work outside the lock, but frequent snapshots of a large list can put pressure on memory and garbage collection. Do not pay that cost for a small list already owned by a single request.

A common wrong fix is to catch `ConcurrentModificationException` and retry the loop. A failed attempt may already have changed the list or sent a message. The retry can repeat that work, and a busy writer can keep invalidating attempts. Worse, the silent termination case never reaches the catch block. Fix the path that changes the list, or define an ownership or locking rule when several threads need access.

**Key points**
- Correct removal through an iterator and safe sharing between threads are separate problems.
- Guard every access to a shared mutable list with the same lock, or use a different ownership design.
- A snapshot reduces time spent processing under a lock, but it costs an allocation and can become stale.

## What Fail-Fast Behaviour Is NOT

```mermaid
flowchart TD
    Guard["Iterator modification check"] --> Safety["Not a lock"]
    Guard --> Guarantee["Not a detection guarantee"]
    Guard --> Model["Not every iterator model"]
```
1. **Iterator modification check** is the comparison a fail-fast iterator performs at selected operations.
2. **Not a lock** means the check does not prevent another thread from writing or ensure that the reader sees its writes.
3. **Not a detection guarantee** means a change can escape the check, as when the loop ends at `hasNext()`.
4. **Not every iterator model** means the collection’s type determines what its iterator observes and which operations it supports.

### Not a Lock

Two threads can interfere with each other without either seeing an exception. A counter comparison does not make a later array read and an intervening write run in a safe order. The reverse is equally important: a single thread can cause the exception by calling a list method that invalidates its own iterator. Treat the exception as a clue about how a traversal was used, not as proof that the application has a second writer thread.

### Not a Detection Guarantee

Fail-fast checks are best effort. The two-element example is enough to show why code must not depend on an exception: it behaves incorrectly on one thread despite never throwing. A unit test that exercises only a one-element list can make the exception look like part of the method’s contract. A useful regression test checks which elements were visited or which IDs were collected, as well as what remains in the list.

### Not Every Iterator Model

The `Iterator` interface does not require every collection to detect changes in the same way. A `CopyOnWriteArrayList` iterator reads the array present when that iterator was created. Adding an element or replacing an entry with a different reference publishes a new backing array without changing the one the iterator captured. The iterator’s `remove()` operation is unsupported. This can suit a short list of listeners that is read often and changed rarely; frequent edits that copy the array can make it a poor default.

```java
package com.example.reservations;

import java.time.Instant;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

public final class SnapshotIteratorExample {
    public static void main(String[] args) {
        var first = new Reservation("R-17", Instant.EPOCH);
        var second = new Reservation("R-18", Instant.EPOCH.plusSeconds(60));
        var reservations = new CopyOnWriteArrayList<>(List.of(first));

        var cursor = reservations.iterator();
        reservations.add(second); // The existing iterator keeps its original array.

        while (cursor.hasNext()) {
            System.out.println(cursor.next().id());
        }
        System.out.println("Current size: " + reservations.size());
    }
}
```

The iterator prints `R-17` only, then the final line reports `Current size: 2`. The iterator and the current list give different answers because they are reading different arrays. That is the documented traversal model, not an undetected failure.

**Key points**
- `ConcurrentModificationException` can occur on one thread.
- A traversal that throws no exception can still be wrong.
- Read the collection’s iterator contract before assuming it detects writes, sees new entries, or supports removal.

## Putting It All Together

Return to the order service. Its cleanup step needs the IDs of the expired reservations it actually removed and must preserve the order of those still active. It uses an `ArrayList` owned by the request, so it needs neither a lock nor a defensive copy. An explicit iterator allows inspection, removal, and ID collection in one pass. If the service stops needing those IDs, `removeIf` expresses the simpler job directly.

```mermaid
flowchart TD
    Input["R-17 expired, R-18 expired, R-19 active"] --> First["Remove R-17 and record its ID"]
    First --> Second["Remove R-18 and record its ID"]
    Second --> Third["Read R-19, then keep it"]
    Third --> Result["Removed R-17 and R-18, retained R-19"]
```
1. **R-17 expired, R-18 expired, R-19 active** sets up two adjacent matches followed by one non-match. The adjacency tests whether removal leaves the cursor at the next unread entry.
2. **Remove R-17 and record its ID** shifts `R-18` into the first position. Iterator removal puts the cursor back at that position.
3. **Remove R-18 and record its ID** reads that first position again, removes its new occupant, and leaves the cursor ready to read `R-19`.
4. **Read R-19, then keep it** calls `next()`, which returns `R-19` and advances the cursor. Because `R-19` is active, the loop does not call `remove()`. **Removed R-17 and R-18, retained R-19** is the final result once `hasNext()` returns false.

The following check puts one deadline exactly at the cutoff. It checks both the returned IDs and the remaining list. Checking only that the method finished would miss the original failure.

```java
package com.example.reservations;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;

public final class ReservationCleanupExample {
    public static void main(String[] args) {
        var cutoff = Instant.parse("2026-12-01T10:00:00Z");
        var earlier = new Reservation("R-17", cutoff.minusSeconds(1));
        var atCutoff = new Reservation("R-18", cutoff);
        var later = new Reservation("R-19", cutoff.plusSeconds(60));
        var reservations = new ArrayList<>(List.of(earlier, atCutoff, later));

        List<String> removedIds =
                ReservationCleanup.discardExpiredAndCollectIds(reservations, cutoff);

        if (!removedIds.equals(List.of("R-17", "R-18"))) {
            throw new AssertionError("Expected both expired IDs, got " + removedIds);
        }
        if (!reservations.equals(List.of(later))) {
            throw new AssertionError("Expected only R-19, got " + reservations);
        }
    }
}
```

Also test a single expired entry and an expired entry followed by an active one. Those were the two shapes that made the original implementation look inconsistent. An empty list and a list with no expired entries check that the loop makes no changes when it has nothing to remove.

In a code review, follow the list reference as well as the loop body. A helper named `expireReservation()` can invalidate a traversal just as easily as a visible call to `list.remove()`, if it owns another reference to the same list. First establish who can change the list. Then choose a traversal operation that owns the changes it makes. Finally, test the result rather than the presence or absence of an exception.

**Key points**
- Choose the removal operation from the job and the ownership of the collection.
- Test adjacent removals, deadline boundaries, and the elements that remain.
- Fix the unexpected modification rather than catching the symptom or trusting its absence.
