# Queues, Deques and PriorityQueue

A team runs about 200,000 background jobs a day. The first version keeps them in an `ArrayList` and always takes the job at index zero: `jobs.remove(0)`. It is fine on a laptop with fifty jobs. In staging with a hundred thousand it crawls. `ArrayList.remove(0)` copies every remaining reference one slot to the left, so draining a backlog of n jobs from the head costs n(n − 1)/2 reference copies — around five billion for a backlog of 100,000, or twenty billion if all 200,000 jobs are queued before draining begins.

The fix is not a faster machine. It is a different contract. `ArrayDeque` stores a head index and a tail index into a single object array. `pollFirst()` is one array read, one slot cleared to null, and one index advanced. Draining the same jobs becomes linear in the number of jobs.

The second problem looks similar and is not. Retry jobs must run in the order of their deadline, which has nothing to do with the order they arrived. Sorting the whole list every ten seconds can cost O(n log n) per tick in the worst case, although already sorted input is cheaper. A `PriorityQueue` keeps the smallest element at the front at all times, so the next job costs O(log n) to remove and O(1) to look at.

The third problem is the stack. A parser built on `java.util.Stack` works, but `Stack` extends `Vector`, so every `push` and `pop` takes a monitor, and the class is legacy. `ArrayDeque` gives the same last-in-first-out order through `push` and `pop`, without the lock.

**A queue exposes a head for inspection or removal. Its ordering policy may be FIFO or based on priority; a deque also lets you choose an end, including using the same end for LIFO stack operations. The implementation determines the cost.**

## The Contract: Queue, Deque and the Cost of Each Choice

`Queue` extends `Collection` and declares six queue-specific methods, arranged in three pairs. Each pair does the same job with a different failure policy: one throws on failure, the other returns a special value. This is the part beginners get wrong, because `remove()` and `poll()` look interchangeable until the queue is empty.

| Operation | Throws on failure | Returns a value on failure |
|---|---|---|
| Insert | `add(e)` — `IllegalStateException` when full | `offer(e)` — returns `false` when full |
| Remove head | `remove()` — `NoSuchElementException` when empty | `poll()` — returns `null` when empty |
| Inspect head | `element()` — `NoSuchElementException` when empty | `peek()` — returns `null` when empty |

`Deque` extends `Queue` and adds the second end: `addFirst`, `addLast`, `offerFirst`, `offerLast`, `removeFirst`, `removeLast`, `pollFirst`, `pollLast`, `getFirst`, `getLast`, `peekFirst`, `peekLast`, plus `removeFirstOccurrence`, `removeLastOccurrence` and `descendingIterator`. It also carries the stack methods: `push(e)` is `addFirst(e)`, `pop()` is `removeFirst()`, `peek()` is `peekFirst()`. Since Java 21, `Deque` also extends `SequencedCollection`. It redeclares `getFirst()`, `getLast()`, `addFirst()` and `addLast()`, and overrides `reversed()` to return a `Deque<E>`. The result is a view, not a copy: modifications it supports write through to the original deque.

That design is why one implementation can be both a queue and a stack. In a nonempty `ArrayDeque`, `head` points to the first element and the slot immediately before `tail`, wrapping if necessary, holds the last element. `push(e)` inserts at the front by moving `head` backward; `offer(e)` writes at `tail`, advances it, and returns `true` on success.

```mermaid
classDiagram
  direction TB
  class Collection~E~ {
    <<interface>>
  }
  class Queue~E~ {
    <<interface>>
    add(E) boolean
    offer(E) boolean
    remove() E
    poll() E
    element() E
    peek() E
  }
  class SequencedCollection~E~ {
    <<interface>>
  }
  class Deque~E~ {
    <<interface>>
    offerFirst(E) boolean
    offerLast(E) boolean
    pollFirst() E
    pollLast() E
    push(E)
    pop() E
  }
  class BlockingQueue~E~ {
    <<interface>>
    put(E)
    take() E
  }
  class AbstractQueue~E~ {
    <<abstract>>
  }
  class ArrayDeque
  class LinkedList
  class PriorityQueue
  class ArrayBlockingQueue
  Collection <|-- Queue
  Collection <|-- SequencedCollection
  Queue <|-- Deque
  SequencedCollection <|-- Deque
  Queue <|-- BlockingQueue
  Queue <|.. AbstractQueue
  AbstractQueue <|-- PriorityQueue
  AbstractQueue <|-- ArrayBlockingQueue
  BlockingQueue <|.. ArrayBlockingQueue
  Deque <|.. ArrayDeque
  Deque <|.. LinkedList
```

1. `Queue` extends `Collection` and adds the three pairs of queue operations.
2. `Deque` extends both `Queue` and `SequencedCollection` and supports operations at both ends; anything that accepts a `Queue` also accepts a `Deque`.
3. `ArrayDeque` implements `Deque` with a circular array and is a good default for thread-confined queue and stack work.
4. `LinkedList` also implements `Deque`, but stores element references in separately allocated nodes rather than in an array.
5. `PriorityQueue` extends `AbstractQueue`. It has a head selected by comparison rather than arrival, but no deque-style operations at a second end.
6. `ArrayBlockingQueue` extends `AbstractQueue` and implements `BlockingQueue`. It is a bounded FIFO choice when producers and consumers need blocking `put` and `take`.

**Key points**
- On a full bounded queue, `add` throws and `offer` returns `false`. On an empty queue, `remove` and `element` throw while `poll` and `peek` return `null`. An invalid insertion can still throw with either insertion method.
- `Deque` is a superset: `push`/`pop` are `addFirst`/`removeFirst` under other names.
- `PriorityQueue` is a `Queue`, not a `Deque`; there is no "back" in a heap.

## The Two Implementations You Will Actually Use

### ArrayDeque Is the Default

Reach for `ArrayDeque` unless you have a specific reason not to: its Javadoc says it is likely to be faster than `Stack` when used as a stack and faster than `LinkedList` when used as a queue, it grows without copying on every insert, and the `Deque` Javadoc says the `Deque` interface should be used in preference to the legacy `Stack` class.

```java
package com.example.collections;

import java.util.ArrayDeque;
import java.util.Deque;
import java.util.Iterator;

public class ArrayDequeDemo {
    public static void main(String[] args) {
        Deque<String> build = new ArrayDeque<>();
        build.offerLast("compile");
        build.offerLast("test");
        build.offerLast("package");

        System.out.println(build.pollFirst());   // compile
        System.out.println(build.peekFirst());   // test
        System.out.println(build.size());        // 2

        Deque<String> calls = new ArrayDeque<>();
        calls.push("outer");                     // same as addFirst
        calls.push("middle");
        calls.push("inner");
        System.out.println(calls.pop());         // inner
        System.out.println(calls.size());        // 2

        Iterator<String> backwards = calls.descendingIterator();
        while (backwards.hasNext()) {
            System.out.println(backwards.next()); // outer, then middle
        }
    }
}
```

`ArrayDeque` rejects `null` with `NullPointerException`; a null slot marks the absence of an element. It has no configurable maximum capacity and grows as needed, subject to array-size and memory limits. It does not provide capacity-based backpressure.

When an append consumes the spare slot, OpenJDK 25 grows the backing array:

```mermaid
flowchart TD
  A["offerLast(e) delegates to addLast(e)"] --> N{"Is e null?"}
  N -- "yes" --> X["Throw NullPointerException"]
  N -- "no" --> B["Write e at tail"]
  B --> C["Advance tail; wrap to zero at the array end"]
  C --> D{"Does the new tail equal head?"}
  D -- "no" --> E["Return true"]
  D -- "yes" --> F["grow(1): copy into a larger array"]
  F --> G["Shift the occupied suffix, advance head, and clear vacated slots"]
  G --> E
```

1. `offerLast(e)` delegates to `addLast(e)`, which rejects null and writes the element at `tail`.
2. It advances `tail`, wrapping to zero when the index reaches the array length.
3. If the new tail equals `head`, the append has consumed the spare slot and triggers `grow(1)`.
4. Growth copies the old array into a larger one. Normally the old length grows by `oldLength + 2` extra slots below 64, or by half the old length at 64 and above.
5. On this path, growth shifts the occupied suffix to the end of the new array, advances `head` by the added length, and clears the vacated slots. `tail` stays at its already advanced position and the logical order is preserved.
6. `offerLast` returns `true` if the insertion succeeds. Growth can take linear time and allocation can fail.

The wrong-way/right-way comparison for stacks is small but real, because `Stack` is still in the JDK and still gets used:

```java
package com.example.collections;

import java.util.ArrayDeque;
import java.util.Deque;
import java.util.Stack;

public class StackVersusDeque {
    // wrong: Stack extends Vector, so every push and pop takes a monitor
    static int depthWithStack(String text) {
        Stack<Character> stack = new Stack<>();
        for (char c : text.toCharArray()) {
            if (c == '(') stack.push(c);
            if (c == ')' && (stack.isEmpty() || stack.pop() != '(')) return -1;
        }
        return stack.size();
    }

    // right: Deque is the interface, ArrayDeque is the implementation
    static int depthWithDeque(String text) {
        Deque<Character> stack = new ArrayDeque<>();
        for (char c : text.toCharArray()) {
            if (c == '(') stack.push(c);
            if (c == ')' && (stack.isEmpty() || stack.pop() != '(')) return -1;
        }
        return stack.size();
    }
}
```

### PriorityQueue When Order Is a Ranking, Not an Arrival

`PriorityQueue` is a binary min-heap backed by an `Object[]`. `peek()` reads the head in O(1), and `poll()` takes O(log n) in the worst case. `offer()` takes amortized O(log n); a single offer can take O(n) when it grows the array. The head is least according to the supplied `Comparator`, or according to natural ordering if no comparator is supplied. Equal-ranked elements have no guaranteed removal order.

```java
package com.example.collections;

import java.time.Duration;
import java.time.Instant;
import java.util.Comparator;
import java.util.PriorityQueue;
import java.util.Queue;

public class RetryScheduler {
    record Job(String id, Instant due, int attempt) {}

    private static final Comparator<Job> BY_DUE_DATE =
            Comparator.comparing(Job::due).thenComparing(Job::id);

    public static void main(String[] args) {
        Queue<Job> queue = new PriorityQueue<>(BY_DUE_DATE);
        Instant now = Instant.parse("2026-12-01T10:00:00Z");
        queue.offer(new Job("invoice-7", now.plus(Duration.ofSeconds(30)), 1));
        queue.offer(new Job("invoice-9", now.plus(Duration.ofSeconds(5)), 3));
        queue.offer(new Job("invoice-7", now.plus(Duration.ofSeconds(10)), 2));

        while (!queue.isEmpty()) {
            Job next = queue.poll();
            System.out.println(next.id() + " attempt " + next.attempt());
        }
    }
}
```

The output is `invoice-9 attempt 3`, then `invoice-7 attempt 2`, then `invoice-7 attempt 1`. The demo drains the queue immediately; it demonstrates deadline ranking, not waiting until a job is due. For equal deadlines, different IDs sort by ID; if both deadline and ID match, removal order is unspecified. To break ties by admission order, use an admission sequence as the secondary key.

The heap is a tree drawn inside an array. The child indices of slot `i` are `2i + 1` and `2i + 2` when those slots are occupied. For `i > 0`, the parent index is `(i - 1) / 2` using integer division; slot 0 has no parent. The only rule is that a parent is never greater than its children:

```mermaid
flowchart TD
  S0["slot 0: 1"] --> S1["slot 1: 2"]
  S0 --> S2["slot 2: 4"]
  S1 --> S3["slot 3: 5"]
  S1 --> S4["slot 4: 3"]
```

1. Slot 0 holds `1`, the smallest value, which is what `peek()` returns.
2. Slot 1 holds `2` and slot 2 holds `4`, the two children of slot 0; both are larger than their parent.
3. Slot 3 holds `5` and slot 4 holds `3`, the children of slot 1; slot 4 sits below slot 1 in the tree but to the right in the array.
4. The heap invariant imposes no relative order on siblings, so slot 1 need not be smaller than slot 2. Sift-down can still compare the two children to decide which one moves up.
5. Reading the array left to right gives `1, 2, 4, 5, 3` — not sorted; only the parent-child rule holds.

**Key points**
- `ArrayDeque` is a good non-thread-safe queue and stack; it rejects `null` and grows when an insertion consumes its spare slot.
- `PriorityQueue` gives O(1) peek, O(log n) worst-case poll, and amortized O(log n) insertion. Iteration is not guaranteed to be sorted.
- Use a `Comparator` in the constructor and make the ordering fields immutable.

## Under the Hood

OpenJDK 25 stores the deque state in `transient Object[] elements`, `transient int head`, and `transient int tail`. The no-argument constructor allocates 17 slots, with room for 16 elements before growth. The seventeenth append consumes the spare slot and grows the array to 36 slots. Wraparound uses an index bounds check, not a power-of-two mask.

There is no separate size field. `ArrayDeque.size()` subtracts `head` from `tail` and adds the array length if the difference is negative, so computing size takes constant time.

Here is the successful call path for `deque.offerLast(x)` with a non-null element:

```mermaid
sequenceDiagram
  participant C as Caller
  participant D as ArrayDeque
  participant A as Backing array
  C->>D: offerLast(x)
  D->>D: addLast(x), check x is non-null
  D->>A: Store x at tail
  D->>D: Advance tail, wrapping at the array length
  alt new tail equals head
    D->>D: grow(1)
    D->>A: Copy old array into a larger array
    D->>A: Shift the occupied suffix to the new end
    D->>D: Advance head by the added length, leave tail unchanged
    D->>A: Clear vacated slots
  end
  D-->>C: true
```

1. For a receiver declared as `Deque`, the interface call selects `ArrayDeque.offerLast`, which delegates to `addLast`. Erasure removes generic type arguments, not interface dispatch. The JIT may devirtualize and inline these calls.
2. `addLast` rejects null, then stores the reference in `elements[tail]`. Runtime checks and GC barriers may be optimized; the barriers used depend on the collector and do not safely publish the deque to another thread.
3. `inc(tail, elements.length)` advances the tail and returns zero if the index reaches the array length.
4. If the new tail equals `head`, the insertion has consumed the spare slot and calls `grow(1)`. Otherwise `addLast` returns without growing.
5. `grow(1)` uses `Arrays.copyOf` to enlarge the backing array, then shifts the occupied suffix to the end of the new array with `System.arraycopy`.
6. Growth advances `head` by the added length and clears the vacated slots. It leaves `tail` where the insertion advanced it. The original elements retain their logical order and `x` is now last.

`PriorityQueue` stores a `transient Object[] queue`, an `int size`, a final `Comparator<? super E>` and a `transient int modCount`. The default constructor allocates 11 slots. Like `ArrayDeque`, its usual growth adds `old + 2` slots below length 64 and half the old length, rounded down, at 64 and above. For the default priority queue, the first lengths are 11, 24, 50, and 102.

Take a queue holding `[1, 2, 4, 5, 3]` and call `offer(0)`:

1. `offer` rejects `null` with `NullPointerException` and increments `modCount`.
2. `size` is 5 and `queue.length` is 5, so `grow(6)` runs first; the new array has 12 slots and the five old elements are copied with `Arrays.copyOf`.
3. `siftUp(5, 0)` starts with a hole at index 5 and holds `0` locally. Its parent at index `(5 - 1) / 2 = 2` holds `4`; since `0 < 4`, `4` moves down to index 5 and the hole moves to index 2.
4. The next parent is index `(2 - 1) / 2 = 0`, holding `1`; `0 < 1`, so `1` moves down to index 2 and the hole reaches slot 0.
5. Slot 0 has no parent, so `0` is written there and `size` becomes 6; the array is `[0, 2, 1, 5, 3, 4]`.
6. `offer` returns `true`. The sift uses at most floor(log₂(n)) comparisons, where `n` is the new size. This offer also incurred the array copy in step 2.

`poll()` returns `null` if the queue is empty. Otherwise it saves the root, decrements `size`, reads the last element into a local variable, and clears that element's old slot. If entries remain, sift-down starts with a hole at the root. It moves the smaller child up while that child compares less than the held element, then writes the held element into the final hole. The saved root is returned.

For an ordinary collection such as a `List`, the constructor obtains the elements via `toArray()` and heapifies bottom-up, sifting from index `(size / 2) - 1` down to 0. It can skip heapify when copying a `SortedSet` or an instance whose exact class is `PriorityQueue`, preserving the source comparator in those cases. Bottom-up heapify is O(n): leaves do no work, most internal nodes can move only a short distance, and few nodes are high enough to sift far.

All of this happens on the calling thread. There are no background threads, no locks, and no visibility guarantees: a second thread reading the `head` field may see an old value and a half-written array.

### See It Yourself

Attach the OpenJDK 25 sources in your debugger and step from `ArrayDeque.offer` through `offerLast` into `addLast`. Starting with the no-argument constructor, append 17 non-null elements without removing any. The first 16 leave `head` at 0 and advance `tail` to 16 in a 17-slot array. The seventeenth wraps `tail` to 0 and triggers `grow(1)`. After growth, the length is 36, `head` is 19, and `tail` is 0. Step through `size()` to see the negative index difference adjusted by the array length.

For `PriorityQueue`, run this and read the array, which is the heap layout, not sorted order:

```
jshell> var q = new PriorityQueue<>(List.of(5, 1, 4, 2, 3));
q ==> [1, 2, 4, 5, 3]
jshell> q.offer(0)
$2 ==> true
jshell> Arrays.toString(q.toArray())
$3 ==> "[0, 2, 1, 5, 3, 4]"
jshell> q.poll()
$4 ==> 0
```

Set a breakpoint on `java.util.PriorityQueue.siftUpComparable` (or `siftUp` on older JDKs) and on `siftDownComparable` to watch the index comparisons behind those array states. The slot layout and parent-child rule describe OpenJDK's heap implementation. The public contract guarantees a least element at the head, not a particular layout or iteration order.

**Key points**
- `ArrayDeque` uses conditional index wraparound; its backing array length need not be a power of two.
- `PriorityQueue` stores a binary min-heap in an array. Each sift walks at most one path, but an insertion that grows the array also copies it.
- Heapifying a collection in the constructor is O(n) because half the array has no children.

## Production Concerns and Pitfalls

Neither `ArrayDeque` nor `PriorityQueue` is thread-safe. Concurrent offers to an `ArrayDeque` can overwrite the same tail slot; concurrent offers to a `PriorityQueue` can race on its size and heap updates. Lost entries can go undetected, but failures are also possible. For a blocking handoff, `ArrayBlockingQueue` is a bounded FIFO array using one `ReentrantLock` and two conditions. `LinkedBlockingQueue` uses separate put and take locks and an `AtomicInteger` count; its default capacity is `Integer.MAX_VALUE`, so supply a smaller bound when needed. `SynchronousQueue` has no storage and hands items directly from producer to consumer, as in `Executors.newCachedThreadPool()`. `Executors.newFixedThreadPool(n)` uses the effectively unbounded default `LinkedBlockingQueue`, so sustained overload normally accumulates queued work.

The second pitfall is mutable ordering state. A heap is only a heap while the ordering of its elements does not change on its own:

```java
package com.example.collections;

import java.util.PriorityQueue;

public class MutableKeyTrap {
    // wrong: the field that decides order can change after insertion
    static final class MutableJob implements Comparable<MutableJob> {
        String id;
        int priority;
        MutableJob(String id, int priority) { this.id = id; this.priority = priority; }
        @Override public int compareTo(MutableJob other) {
            return Integer.compare(priority, other.priority);
        }
    }

    // right: the ordering fields are final, so the heap stays a heap
    record FixedJob(String id, int priority) implements Comparable<FixedJob> {
        @Override public int compareTo(FixedJob other) {
            return Integer.compare(priority, other.priority);
        }
    }

    public static void main(String[] args) {
        PriorityQueue<MutableJob> broken = new PriorityQueue<>();
        MutableJob job = new MutableJob("a", 5);
        broken.offer(job);
        broken.offer(new MutableJob("b", 1));
        job.priority = 0;                     // a now ranks ahead of its parent
        System.out.println(broken.peek().id); // b, even though a now ranks first

        PriorityQueue<FixedJob> sound = new PriorityQueue<>();
        FixedJob fixed = new FixedJob("a", 5);
        sound.offer(fixed);
        sound.offer(new FixedJob("b", 1));
        if (sound.remove(fixed)) sound.offer(new FixedJob("a", 99)); // remove, then re-add
        System.out.println(sound.poll().id);  // b
    }
}
```

`PriorityQueue` has no way to know a stored element changed; there is no listener and no re-heapify. Keep everything that affects comparison stable while an entry is queued, including mutable objects reached through final references and any external comparator state. A record with an `int` priority is one way to do that. To change a priority, remove the old entry and insert an updated one. Note that `remove(Object)` is O(n): it scans the array for `equals`, then repairs the heap from that index.

The third pitfall is the comparator itself. Two mistakes are common: subtracting to compare, which overflows for large values, and a comparator that is not transitive, which makes the heap produce arbitrary order.

```java
package com.example.collections;

import java.util.Comparator;
import java.util.List;
import java.util.PriorityQueue;

public class ComparatorTraps {
    record Order(String id, int amountCents) {}

    public static void main(String[] args) {
        // wrong: the subtraction overflows when the spread exceeds Integer.MAX_VALUE
        Comparator<Order> byAmountWrong = (a, b) -> a.amountCents() - b.amountCents();
        // right: Integer.compare cannot overflow and is consistent
        Comparator<Order> byAmount = Comparator.comparingInt(Order::amountCents);

        List<Order> orders = List.of(
                new Order("o1", 2_000_000_000),
                new Order("o2", -2_000_000_000),
                new Order("o3", 0));
        PriorityQueue<Order> queue = new PriorityQueue<>(byAmount);
        queue.addAll(orders);
        System.out.println(queue.poll().id());   // o2
    }
}
```

With `byAmountWrong`, `2_000_000_000 - (-2_000_000_000)` overflows to a negative number, so the heap believes the large order is smaller than the negative one and `poll` returns the wrong element. `Integer.compare` returns -1, 0 or 1 and never overflows.

A fourth concern is memory. Neither `PriorityQueue` nor `ArrayDeque` provides a configurable capacity bound or capacity-based backpressure. Sustained growth can exhaust memory or hit an array-size limit. On a full `ArrayBlockingQueue`, immediate `offer` returns `false` and `put` waits for space unless interrupted. The optional fairness setting grants waiting producers and consumers FIFO access; the default does not guarantee their access order.

```mermaid
flowchart TD
  A["Choosing a queue class"] --> B{"Which ordering do I need?"}
  B -- "FIFO" --> C{"Shared without an external lock?"}
  B -- "ranking" --> D{"Shared without an external lock?"}
  B -- "either end" --> E{"Shared without an external lock?"}
  C -- "no" --> F["ArrayDeque: offerLast and pollFirst"]
  C -- "yes" --> G["ArrayBlockingQueue for bounded FIFO handoff"]
  D -- "no" --> H["PriorityQueue with a Comparator"]
  D -- "yes" --> I["PriorityBlockingQueue with a Comparator"]
  E -- "no" --> J["ArrayDeque: operations at both ends"]
  E -- "yes" --> K["ConcurrentLinkedDeque or bounded LinkedBlockingDeque"]
```

1. Start with FIFO, priority ranking, or operations at both ends.
2. For shared FIFO, choose `ArrayBlockingQueue` if you need a bounded blocking handoff, or `ConcurrentLinkedQueue` if you need neither blocking waits nor a capacity bound.
3. For shared ranking, use `PriorityBlockingQueue`. It selects by priority but does not limit capacity or wait for a deadline.
4. For shared operations at both ends, use `ConcurrentLinkedDeque`, or specify a capacity on `LinkedBlockingDeque` when you need bounded blocking operations.
5. For thread-confined use, choose `ArrayDeque` for FIFO or both ends, and `PriorityQueue` for ranking.

**Key points**
- `ArrayDeque` and `PriorityQueue` require thread confinement or external synchronization when shared with writers.
- Keep comparison inputs stable while queued and use a transitive comparator; do not expect the queue to diagnose violations.
- Unbounded queues offer no capacity-based backpressure; bound admission where outstanding work can accumulate.

## What Queues, Deques and PriorityQueue Are NOT

### They Are Not Thread-Safe Collections

`ArrayDeque`, `LinkedList`, and `PriorityQueue` require external synchronization for shared access with writers. Their iterators are fail-fast on a best-effort basis. `PriorityQueue` checks a modification count; `ArrayDeque` tracks remaining elements and can detect interference, for example when it encounters an unexpected null slot. Neither guarantees `ConcurrentModificationException` under concurrent mutation. Use consistent external synchronization or an appropriate concurrent queue or deque.

### PriorityQueue Is Not a Sorted List

It is a heap. `peek()` gives you the smallest element, and repeatedly polling a queue with no intervening insertions yields elements in priority order. Neither `toArray()` nor the iterator promises a particular order, so `new ArrayList<>(pq)` is not guaranteed to be sorted and `pq.stream().limit(3)` is not guaranteed to return the three smallest. `pq.contains(x)` is a linear scan. For a non-destructive traversal in priority order, poll a copy. A `TreeSet` supports sorted iteration if elements that compare equal should count as a single entry.

### ArrayDeque Is Not a Bounded Buffer or a Blocking Queue

It has no capacity limit and no `put`/`take`. There is no way to say "wait until there is room" and nothing stops a producer from outrunning a consumer. When capacity matters — a thread pool's work queue, a socket reader feeding a writer — use `ArrayBlockingQueue` or a bounded `LinkedBlockingQueue`, which give you backpressure as an explicit behaviour instead of a slow march toward `OutOfMemoryError`.

**Key points**
- Use a concurrent collection or guard every access, including iteration, with the same external lock.
- A priority queue does not guarantee sorted traversal through `toArray()` or its iterator.
- An unbounded queue provides no capacity-based backpressure of its own.

## Putting It All Together

The single-threaded example below ranks pending jobs by numeric priority and pushes a record onto an undo stack when it selects a job. It does not run jobs, hand them between threads, or schedule retries. The production sketch that follows adds bounded FIFO intake and deadline-based retries.

```java
package com.example.collections;

import java.util.ArrayDeque;
import java.util.Comparator;
import java.util.Deque;
import java.util.PriorityQueue;
import java.util.Queue;

public class JobRunner {
    record Job(String id, int priority, int attempt) {}
    record Step(String description) {}

    private final Queue<Job> pending =
            new PriorityQueue<>(Comparator.comparingInt(Job::priority).thenComparing(Job::id));
    private final Deque<Step> undo = new ArrayDeque<>();

    void submit(Job job) {
        pending.offer(job);
    }

    Job next() {
        Job job = pending.poll();
        if (job != null) {
            undo.push(new Step("run " + job.id() + " attempt " + job.attempt()));
        }
        return job;
    }

    public static void main(String[] args) {
        JobRunner runner = new JobRunner();
        runner.submit(new Job("report", 5, 0));
        runner.submit(new Job("login", 1, 0));
        runner.submit(new Job("cleanup", 3, 0));

        Job first = runner.next();
        System.out.println(first.id());                 // login
        System.out.println(runner.next().id());         // cleanup
        System.out.println(runner.undo.peek().description()); // run cleanup attempt 0
    }
}
```

A `PriorityBlockingQueue` is useful when consumers should wait for ranked work to exist, not when they should wait for a deadline. Its `put()` can contend for the internal lock but does not wait for capacity. For the design below, one worker owns the retry heap and decides when to run its head.

```mermaid
flowchart LR
  P["Producer thread"] -->|"put; wait for intake space"| Q["ArrayBlockingQueue capacity 100"]
  Q -->|"take with no pending retries; timed poll before the next deadline"| W["Worker thread"]
  W -->|"enqueue failed job with a new deadline"| H["Worker-owned PriorityQueue of retries"]
  H -->|"peek next deadline; poll only when due"| W
  W -->|"push completed step"| U["Worker-owned ArrayDeque undo stack"]
```

1. The producer calls `put` on the bounded intake queue, waiting for space when all 100 intake slots are occupied.
2. The worker first checks for a due retry. With none pending, it can call `take` on intake. If the next retry is not yet due, it calls timed `poll` on intake using the time until that deadline, so either new work or the deadline can end the wait.
3. On a retryable failure, the worker inserts a new deadline entry into its private retry heap. The heap ranks deadlines; the worker enforces readiness.
4. After completing a step, the worker pushes it onto the undo deque. Push is amortized O(1), with an occasional resize.
5. The intake bound counts only jobs waiting on intake. To cap all accepted but unfinished jobs, acquire a permit at admission and release it only when the job finishes or is abandoned, not when it moves to the retry heap.

`Queue` defines head operations, not a universal FIFO policy. `ArrayDeque` gives FIFO when you append at one end and remove at the other, with amortized O(1) appends and O(1) head removals. `PriorityQueue` gives smallest-first removal in O(log n) worst-case time and provides O(1) `peek()`. `BlockingQueue` adds waiting operations such as `take()`, `put()`, and timed `poll()` alongside immediate methods. `ArrayBlockingQueue` implements that handoff with a lock and two conditions. Choose based on ordering, capacity, and how callers should handle empty and full states.

**Key points**
- Pick the interface from the ordering contract, then the class from the concurrency and capacity requirements.
- A bounded blocking queue is the standard backpressure boundary between threads; a `PriorityQueue` answers "what is next".
- `ArrayDeque` covers both queue and stack roles: end inspection and removal are O(1), and end insertion is amortized O(1).
