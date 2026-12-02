# Comparable and Comparator

Your support dashboard shows tickets in the order they arrived from the API: `1042`, `1007`, `1031`. An engineer looking for ticket `1007` has to scan the page. The support lead has a different problem: the two critical tickets should appear above the routine one, whichever ticket has the smaller number.

Both ask you to sort the same objects. The engineer wants ticket numbers in ascending order. The support lead wants higher urgency first and, among equally urgent tickets, earlier arrivals first. The attributes you consult to decide which item comes first are called *sort keys*.

If you put the support lead’s rule inside the ticket class, every caller that asks for the default order gets a queue view, including the engineer. If every caller writes the ticket-number rule from scratch, you have several copies of a rule the application already agrees on.

Give the ticket class one default order, called its *natural order*, and pass the queue’s rule only where it is needed. One set of tickets can now serve both views without storing a second set of ticket objects or changing what a ticket means.

**`Comparable` defines a type’s natural order, while `Comparator` supplies an ordering rule that a caller can choose independently of the type.**

## Two Orders, One Type

A comparison answers a question about two values: should the first come before, tie with, or come after the second? The answer is an `int`. A negative value means before, zero means a tie, and a positive value means after. Only the sign matters. Returning `-42` means the same thing as returning `-1`.

`Comparable<T>` is an interface you implement on the class you own. Its `compareTo(T other)` method compares the receiving object, `this`, with `other`. `Comparator<T>` is an interface for a separate rule. Its `compare(T first, T second)` method receives both objects. Here, `T` is the type of value being compared.

```mermaid
flowchart LR
    Tickets["Tickets"] --> NumberView["Number view"]
    Tickets --> QueueView["Queue view"]
    NumberView --> Natural["Ticket number"]
    QueueView --> Urgency["Urgency"]
    Urgency --> Arrival["Arrival if tied"]
    Arrival --> NumberTie["Ticket number if tied"]
```
1. **Tickets** supplies the same ticket objects to **Number view** and **Queue view**. Each view chooses its own rule.
2. **Number view** uses **Ticket number** as its only key. A lower number comes first.
3. **Queue view** checks **Urgency** first. A higher urgency comes first, regardless of when either ticket arrived.
4. If **Urgency** ties, **Arrival if tied** puts the earlier ticket first.
5. If arrival ties too, **Ticket number if tied** puts the lower number first. This makes the display order independent of the input order for distinct ticket numbers.

In this application, a ticket number is a permanent identity: two objects with the same number represent the same ticket, even if their urgency differs. That makes number order a reasonable natural order. The class makes the same choice for equality, so two tickets compare as zero in natural order exactly when `equals` says they are equal. That agreement is called *consistency with equals*.

```java
package com.example.tickets;

import java.time.Instant;
import java.util.Objects;

public final class Ticket implements Comparable<Ticket> {
    private final long number;
    private final int urgency;
    private final Instant openedAt;

    public Ticket(long number, int urgency, Instant openedAt) {
        this.number = number;
        this.urgency = urgency;
        this.openedAt = Objects.requireNonNull(openedAt, "openedAt");
    }

    public long number() {
        return number;
    }

    public int urgency() {
        return urgency;
    }

    public Instant openedAt() {
        return openedAt;
    }

    @Override
    public int compareTo(Ticket other) {
        return Long.compare(number, other.number); // Compare without subtracting.
    }

    @Override
    public boolean equals(Object other) {
        return other instanceof Ticket ticket && number == ticket.number;
    }

    @Override
    public int hashCode() {
        return Long.hashCode(number);
    }
}
```

`Long.compare` returns the right sign even for values at opposite ends of the `long` range. `Objects.requireNonNull` rejects a missing opening time at construction, where the caller can identify the bad input, rather than later during a sort. All three fields are final, and `Instant` is immutable, so one `Ticket` instance supplies the same keys throughout a sort.

You do not have to implement `Comparable` just because objects of a type can be sorted. If several rules are equally valid and none is a stable default, expose comparators and require callers to choose. Changing an established natural order can change which objects a sorted collection treats as duplicates, even if its callers never change a line.

**Key points**
- Comparison consumers use the sign, not the size, of the returned `int`.
- Implement `Comparable` when the type has a clear, durable default order.
- Keep the natural order consistent with `equals` unless you have a reason to document the difference.

## Write the Comparison Once

The queue needs three keys in different directions. A *key extractor* is a function that takes a ticket and returns one of those keys. For example, `Ticket::urgency` is a method reference: it tells the comparator to call `urgency()` on each ticket it compares.

```java
package com.example.tickets;

import java.util.Comparator;

public final class TicketOrders {
    public static final Comparator<Ticket> QUEUE =
            Comparator.comparingInt(Ticket::urgency)
                    .reversed() // Reverse urgency only, before adding other keys.
                    .thenComparing(Ticket::openedAt)
                    .thenComparingLong(Ticket::number);

    private TicketOrders() {
    }
}
```

`comparingInt` builds an ascending rule for a primitive `int` key without boxing that key into an `Integer`. `reversed()` turns that rule into descending urgency. `thenComparing` reaches the opening time only if urgency ties, and uses `Instant`’s natural order: earlier first. `thenComparingLong` reaches the ticket number only if both previous keys tie.

```mermaid
flowchart TD
    Pair["Ticket pair"] --> Urgency["Urgency descending"]
    Urgency -->|"Different"| Result["Return sign"]
    Urgency -->|"Tie"| Arrival["Arrival ascending"]
    Arrival -->|"Different"| Result
    Arrival -->|"Tie"| Number["Number ascending"]
    Number --> Result
```
1. **Ticket pair** supplies the first and second tickets to **Urgency descending**.
2. If urgency is **Different**, **Return sign** reports the ticket with the higher urgency as first. Arrival and number are not read by the later rules.
3. On a **Tie**, **Arrival ascending** compares the opening times, with the earlier time first.
4. If arrival is **Different**, **Return sign** reports the time comparison. The number rule does not run.
5. On another **Tie**, **Number ascending** compares the numbers. **Return sign** reports that result, including zero if the numbers tie too.

Use `sort(null)` on a list to ask for natural order and `sort(TicketOrders.QUEUE)` to pick the queue order. Both calls reorder their receiver. The following example copies the input list first so producing one view does not alter the other.

```java
package com.example.tickets;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;

public final class TicketViews {
    public static void main(String[] args) {
        List<Ticket> incoming = List.of(
                new Ticket(1042, 9, Instant.parse("2026-12-01T09:05:00Z")),
                new Ticket(1007, 3, Instant.parse("2026-12-01T08:00:00Z")),
                new Ticket(1031, 9, Instant.parse("2026-12-01T09:00:00Z")));

        List<Ticket> numberView = new ArrayList<>(incoming);
        numberView.sort(null); // Null selects the natural order, not a null policy.

        List<Ticket> queueView = new ArrayList<>(incoming);
        queueView.sort(TicketOrders.QUEUE);

        System.out.println(numbers(numberView));
        System.out.println(numbers(queueView));
        System.out.println(numbers(incoming));
    }

    private static List<Long> numbers(List<Ticket> tickets) {
        return tickets.stream().map(Ticket::number).toList();
    }
}
```

```text
[1007, 1031, 1042]
[1031, 1042, 1007]
[1042, 1007, 1031]
```

The first line makes `1007` easy to find. The second puts `1031` first: it has the same urgency as `1042` but arrived five minutes earlier. The last line confirms that the original list did not change. The copies hold references to the same ticket objects; they do not clone the tickets. `List.of` creates an unmodifiable list, so copying it also gives the sort somewhere it can actually write.

Direction is local to the comparator you reverse. If you move `.reversed()` to the end of the whole chain, the resulting rule still puts higher urgency first, but it puts later arrivals first within an urgency tie and larger ticket numbers first when both urgency and arrival tie. Read the chain from the start and ask at each reversal: “What rule have I built so far?”

**Key points**
- Use `comparingInt` and `comparingLong` for primitive sort keys.
- Each `thenComparing` rule runs only when the preceding rule returns zero.
- Reverse the specific rule you mean to reverse, and copy a list if its original order matters.

## Under the Hood

The contract belongs to `List.sort`, but the implementation depends on the list you use. In this example the object is an `ArrayList`, so the JVM calls `ArrayList.sort`. The following trace describes that route in OpenJDK 25. Other list implementations need not use the same internal classes.

```mermaid
sequenceDiagram
    participant App as App
    participant List as ArrayList
    participant Arrays as Arrays
    participant Sort as TimSort
    participant Rule as Queue rule
    App->>List: sort with queue rule
    List->>Arrays: sort active array range
    Arrays->>Sort: sort with the rule
    loop As comparisons are needed
        Sort->>Rule: compare two tickets
        Rule-->>Sort: return signed result
    end
    Sort-->>Arrays: active range sorted
    Arrays-->>List: return
    List-->>App: sort returns
```
1. **App** calls `sort` with **Queue rule** on an **ArrayList**. The rule chooses between pairs; it does not move any tickets itself.
2. **ArrayList** passes the active range of its backing array to **Arrays**. Unused capacity is outside that range and is not sorted.
3. **Arrays** sees a non-null rule and dispatches to **TimSort**, the object-array sorter for this path.
4. As comparisons are needed, **TimSort** calls **Queue rule** with two ticket references. **Queue rule** returns the first nonzero key comparison, or zero if all keys tie.
5. **TimSort** uses those signs to rearrange references and returns to **Arrays** with the active range sorted.
6. **Arrays** returns to **ArrayList**. After its modification check and bookkeeping, **ArrayList** returns to **App**. The caller now sees the new order in the same list object.

The comparator is built before the sort starts. On first active use of `TicketOrders`, Java initializes the class and evaluates the `QUEUE` field initializer. The factory calls compose the urgency comparison, its reversed form, and the tie-breakers. This step supplies rules, not values: no ticket is examined during construction. When you call `sort`, it gets the already constructed comparator reference. No new comparison chain is needed for each pair.

`ArrayList` holds its elements as references in an `Object[]`. Its `sort` method passes the backing array, bounds from zero to the current size, and the comparator to `Arrays.sort`. It also records its structural modification count, checks it after sorting, and updates it on success. That check can flag unexpected changes; it is not a lock and does not make sorting safe while another thread edits the list.

On the explicit-comparator path, `TimSort` returns immediately for fewer than two elements. Otherwise, it starts by looking for a *run*: a stretch of elements that is already ordered in one direction. If it finds a strictly descending run, it can reverse it. The word *strictly* matters: reversing a stretch containing ties would reverse the input order of some tied elements. For short runs the sorter can extend them with binary insertion, using comparisons to find where an item belongs and moving references to make room.

For larger arrays, TimSort records pending runs by their start positions and lengths. It merges neighboring runs into longer ordered runs. During a merge it compares elements from both runs and copies references as needed, using temporary array space for merge work. The run bookkeeping guides when to merge, so the sorter does not repeatedly combine a growing long run with every tiny run one at a time.

`List.sort` is *stable*: elements that compare as zero keep their order relative to one another. For example, if you removed the arrival and number rules and compared only urgency, `1042` would stay ahead of `1031` in the queue because `1042` was first in the input. Stability preserves ties in the input; it does not choose a business tie-breaker for you.

The natural-order call follows a different comparison path. `ArrayList.sort(null)` still hands the active range to `Arrays.sort`, but the null comparator selects natural ordering. In OpenJDK 25 that object range is sorted by `ComparableTimSort`, which invokes the elements’ `Comparable.compareTo` methods instead of an external comparator’s `compare`. For a ticket pair, the result comes from the `Long.compare` inside `Ticket.compareTo`. A list containing objects that cannot be compared this way can fail at runtime with `ClassCastException`; `List.sort(null)` does not make the compiler verify mutual comparability.

Both paths run synchronously on the calling thread. If a request handler calls `queueView.sort`, that thread performs the comparisons and reference moves before it can respond. For `n` elements the sort can take on the order of `n log n` comparisons in the worst case, but it can use fewer comparisons when it finds long runs. Do not assume a fixed sequence or a fixed number of comparisons, even for two calls with the same size input.

Memory also depends on the input. A large merge can require temporary reference storage proportional to the list size. That is separate from the two backing arrays allocated for the view copies. Sorting in place means the receiver gets reordered; it does not promise that the implementation allocates no scratch space.

### See It Yourself

Run `TicketViews` in a debugger with OpenJDK 25 sources attached. Set a breakpoint in `Ticket.compareTo` and another on `return urgency;` in `Ticket.urgency`. The first sort reaches `compareTo` through `ComparableTimSort`. Continue to the second sort: the urgency breakpoint now shows `TimSort` below the comparator calls, and `openedAt()` is reached only when the urgency comparison ties. If your debugger skips JDK frames, disable that filter before following the stack. Compile and run from the directory containing `src` if you want to verify the result first:

```bash
javac -d out src/com/example/tickets/{Ticket,TicketOrders,TicketViews}.java
java -cp out com.example.tickets.TicketViews
```

**Key points**
- `ArrayList` sorts references in its active backing-array range; it does not copy the ticket objects.
- OpenJDK 25 uses `TimSort` with an explicit comparator and `ComparableTimSort` on this natural-order path.
- A stable sort preserves input order for ties; comparisons and moves still cost time on the caller’s thread.

## Where Comparisons Break in Production

A comparison rule must agree with itself across pairs. If `first` comes before `second`, exchanging the arguments must make `second` come after `first`. The rule must also be *transitive*: if `first` comes before `second` and `second` comes before `third`, then `first` must come before `third`. Finally, if two values compare as zero, they must compare with the same sign against every third value. A sorting algorithm can use what it learned from earlier comparisons only if those rules hold.

```mermaid
flowchart TD
    Rule["Proposed rule"] --> Contract{"Same keys and valid signs?"}
    Contract -->|"No"| Repair["Fix the rule"]
    Contract -->|"Yes"| Cost{"Keys already in memory?"}
    Cost -->|"No"| Prepare["Prepare local keys"]
    Cost -->|"Yes"| Sort["Sort local data"]
    Prepare --> Sort
```
1. Start with **Proposed rule** and check **Same keys and valid signs?** Compare representative pairs and triples, including ties and numeric extremes, and make sure keys do not change during the operation.
2. On **No**, go to **Fix the rule**. Correct the arithmetic or take a snapshot of changing values before trying to sort.
3. On **Yes**, ask **Keys already in memory?** A valid comparison can still be too expensive if its key extractor performs remote work.
4. On **No**, use **Prepare local keys**: fetch or calculate each key before comparisons begin.
5. On **Yes**, go straight to **Sort local data**. Prepared keys take the same path once they are available. Comparisons can now read them without repeated I/O.

Subtraction is an easy way to break the first check. With large positive and negative values, the mathematical difference may not fit in an `int`. Java integer arithmetic wraps, so `Integer.MAX_VALUE - (-1)` becomes `Integer.MIN_VALUE`, a negative result. An ascending comparator then reports the larger value as smaller. The bug may never appear in a test that only uses urgency values from `1` to `9`.

```java
package com.example.tickets;

import java.util.Comparator;

public final class UrgencyComparison {
    private static final Comparator<Ticket> WRONG =
            (first, second) -> first.urgency() - second.urgency(); // Can overflow.

    private static final Comparator<Ticket> RIGHT =
            Comparator.comparingInt(Ticket::urgency); // Compares without subtraction.

    public static void main(String[] args) {
        Ticket high = new Ticket(2010, Integer.MAX_VALUE, java.time.Instant.EPOCH);
        Ticket low = new Ticket(2011, -1, java.time.Instant.EPOCH);

        System.out.println(WRONG.compare(high, low));
        System.out.println(RIGHT.compare(high, low));
    }
}
```

```text
-2147483648
1
```

A comparator that violates its contract can give you the wrong order. On some inputs, the sorter can also detect a violation and throw `IllegalArgumentException`. It does not validate the entire rule. A green test with three ordinary tickets proves only that those particular comparisons happened to work.

Changing keys create a different version of the problem. Imagine an urgency extractor that calls a live scoring service. Two comparisons in the same sort may get different scores for one ticket. Even if the scores do not change, the comparator can call the service many times for the same ticket. Under load this keeps request threads waiting and can push extra work onto a service that was sized for one lookup per ticket. Load the scores once, preferably together if the service supports it, and build immutable `Ticket` instances from that snapshot before sorting. If a key is expensive to compute locally, the same idea trades storage for fewer calculations.

A snapshot controls cost per comparison, not total work. If the database owns the data and the endpoint returns a single queue page, sorting every candidate in Java and then taking 50 rows makes each request pay for the full candidate set. Ask the database for the page in the intended order when it has the required keys. Include the same final tie-breaker in the query: a stable Java sort cannot recover a global order from rows that have already been split into pages.

**Key points**
- Test comparison signs at boundaries, tie behavior against a third value, and transitivity.
- Use primitive comparison methods instead of subtraction or negating arbitrary comparison results.
- Read fixed local keys during a sort; prepare expensive or changing keys before it starts.

## What Comparable and Comparator Are NOT

```mermaid
flowchart LR
    Nulls["Null policy"] --> Rule["Comparison rule"]
    Rule -->|"Pair accepted"| Result["Comparison result"]
    Result --> List["List sort keeps ties"]
    Result --> Tree["TreeSet stores one per tie"]
```
1. **Null policy** determines whether the **Comparison rule** orders null elements or rejects a pair containing one.
2. For a supported pair, the **Comparison rule** returns a **Comparison result**. Each consumer interprets its sign.
3. **List sort keeps ties**: a zero result leaves both elements in the list and preserves their relative order.
4. **TreeSet stores one per tie**: a zero result against a stored element means the set already has an element at that position.

### Not a Replacement for Equality

`equals` answers whether two objects represent the same value under the type’s equality rule. A comparison answers whether they tie under a chosen order. For two tickets with urgency `9`, an urgency-only comparator returns zero even though the ticket numbers, and therefore the ticket identities, differ.

A `TreeSet` is a sorted set. Its ordering rule is also how it decides whether an element is already present. With an urgency-only rule, adding a second critical ticket returns `false` and leaves the first ticket in the set. That is not a bug in the set; the rule told it the second element ties with the first.

```java
package com.example.tickets;

import java.time.Instant;
import java.util.Comparator;
import java.util.TreeSet;

public final class TicketSetDemo {
    public static void main(String[] args) {
        Ticket first = new Ticket(1031, 9, Instant.EPOCH);
        Ticket second = new Ticket(1042, 9, Instant.EPOCH);

        TreeSet<Ticket> byUrgency = new TreeSet<>(
                Comparator.comparingInt(Ticket::urgency)); // Wrong for ticket identity.
        byUrgency.add(first);
        System.out.println(byUrgency.add(second));

        TreeSet<Ticket> byNumber = new TreeSet<>(); // Natural order agrees with equals.
        byNumber.add(first);
        System.out.println(byNumber.add(second));
    }
}
```

```text
false
true
```

Do not assume that `TicketOrders.QUEUE` is suitable for an identity set just because it ends with a ticket number. Two snapshots of ticket `1031` with different urgencies are equal by number, but the queue rule distinguishes them on its first key. Its final key gives distinct numbers a repeatable display order when earlier keys tie. It does not make the queue rule consistent with `equals`. If you need to retain one current snapshot per ticket, select that snapshot by number first, then sort the selected values for display.

### Not a Sorted Collection

Implementing `Comparable` does not cause an `ArrayList` to stay sorted. After `numberView.sort(null)`, `numberView.add(new Ticket(1001, 9, Instant.EPOCH))` would append `1001` to the tail. The next read would see an out-of-order list unless your code sorted it again or inserted the new value in the correct position.

The distinction matters when picking a collection. For a response assembled once, a list and one sort are usually sufficient. If you need ordered insertions and set membership at the same time, a sorted set might be appropriate, but only if its comparison ties have the meaning you want. Also, do not mutate keys of objects stored in a sorted set: the set found a position using the old keys, and changing a field does not move its entry to a new position.

### Not an Automatic Null Policy

A null element is not the same thing as a null comparator passed to `List.sort`. In `sort(null)`, the comparator argument selects natural order. It does not say what to do if one of the elements is null. `Ticket.compareTo(null)` throws `NullPointerException` when it reads the other ticket’s number. The queue comparator likewise has no rule for a missing ticket object.

If a report deliberately retains missing entries, wrap the comparator with `Comparator.nullsLast`. The wrapper handles null ticket references and delegates only on pairs of non-null tickets.

```java
package com.example.tickets;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

public final class TicketReport {
    public static void main(String[] args) {
        List<Ticket> rows = new ArrayList<>();
        rows.add(null);
        rows.add(new Ticket(1031, 9, Instant.EPOCH));

        rows.sort(Comparator.nullsLast(TicketOrders.QUEUE)); // Handle null elements.
        System.out.println(rows.getFirst().number());
        System.out.println(rows.getLast() == null);
    }
}
```

```text
1031
true
```

This wrapper does not handle null keys inside non-null objects. `Ticket` rejects a null opening time, so the queue comparator can compare opening times directly. For a class that permits a missing key, give that specific key its own null policy rather than wrapping only the outer comparator.

**Key points**
- A zero comparison preserves both elements in a list but prevents the second from entering a `TreeSet`.
- An order for display and an order for identity can be different rules.
- Define null handling at the level where missing values can actually occur.

## Putting It All Together

Keep the number rule on `Ticket` because number order is a durable default and agrees with identity. Keep the queue rule on `TicketOrders` because urgency and arrival describe how one view should present the data. Choose the rule where you build the view, which is also where you know whether you can reorder the input or need a copy.

```mermaid
flowchart TD
    Snapshot["Current ticket snapshots"] --> Purpose{"What does the caller need?"}
    Purpose -->|"Lookup display"| Number["Copy and sort by number"]
    Purpose -->|"Queue display"| Queue["Copy and sort by queue rule"]
    Purpose -->|"Unique identities"| Set["Use number order in TreeSet"]
    Number --> Consumer["Return the view"]
    Queue --> Consumer
    Set --> Consumer
```
1. **Current ticket snapshots** supplies the ticket numbers, urgencies, and opening times. Each snapshot has fixed keys, so a comparison reads the same values throughout the operation.
2. **What does the caller need?** separates presentation order from membership. Choose based on the caller’s requirement, not on which comparator is easiest to find.
3. For **Lookup display**, **Copy and sort by number** uses the natural order without changing the input list. **Return the view** delivers the ascending list.
4. For **Queue display**, **Copy and sort by queue rule** puts higher urgency first, followed by earlier arrival and lower number as tie-breakers. **Return the view** delivers the queue list.
5. For **Unique identities**, **Use number order in TreeSet** keeps at most one element per ticket number. **Return the view** delivers an ordered set. This operation does not choose the newest snapshot for you; pick it before inserting if multiple snapshots exist.

Test the ordering rule with inputs that isolate the decision at each stage. A critical ticket arriving later should still beat a routine ticket. Two critical tickets with distinct opening times should come out in opening order, even if their numbers suggest the opposite. Two tickets tied on both urgency and opening time should come out by number, even when the input is reversed.

```java
package com.example.tickets;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;

public final class TicketOrderCheck {
    public static void main(String[] args) {
        Instant oldest = Instant.parse("2026-12-01T08:00:00Z");
        Instant early = Instant.parse("2026-12-01T09:00:00Z");
        Instant late = Instant.parse("2026-12-01T09:05:00Z");

        List<Ticket> queue = new ArrayList<>(List.of(
                new Ticket(1010, 9, late),
                new Ticket(1042, 9, early),
                new Ticket(1007, 3, oldest),
                new Ticket(1031, 9, early)));

        queue.sort(TicketOrders.QUEUE);

        List<Long> actual = queue.stream().map(Ticket::number).toList();
        List<Long> expected = List.of(1031L, 1042L, 1010L, 1007L);
        if (!expected.equals(actual)) { // One mismatch exposes the changed key order.
            throw new AssertionError("Expected " + expected + ", got " + actual);
        }
    }
}
```

In this check, `1007` is the oldest ticket but goes last because urgency wins. `1010` has the lowest number among the critical tickets but follows both earlier critical tickets because time wins before number. `1031` and `1042` tie on the first two keys, so their numbers decide the result. The check exits without printing on success.

Do not introduce a natural order just to shorten one call to `sort`. Start by writing the rule the caller needs. Move a rule onto the type only when it has a domain meaning that should hold across callers. The useful distinction is not “one method versus two arguments.” It is whether the order belongs to the value or to the job you are doing with it.

**Key points**
- Use natural order for a durable default and named comparators for specific views.
- Keep comparison keys fixed during sorting and make each tie-breaker explicit.
- Verify the order with examples that force every key to decide at least one comparison.
