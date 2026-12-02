# Immutability and final

At 09:00, a delivery service accepts order `ORD-42` with two stops: `North Hub` and `Market Street`. The request handler passes the list to a `DeliveryPlan` and queues that plan for a worker. The worker will read it when it has capacity.

Before the worker starts, the handler clears the list to reuse it. Now the worker sees a plan with no stops. Nobody called a setter. The list field was even marked `final`.

The problem is that the handler and the plan held references to the same list. A reference lets Java code find and use an object. Two references to the same object are called *aliases*. Marking the plan’s field `final` prevented the field from being reassigned; it did not stop the handler from clearing the shared list.

The fix is to capture the stops when the plan is created and prevent callers from modifying them through the plan. If dispatch adds a stop later, it creates a new plan. A worker already holding the old plan still sees exactly what was accepted.

**An immutable object is an object whose observable state cannot change after construction.**

## One Assignment Is Not One State

A variable that holds a reference and the object it refers to are two different things. When you assign a list to a field, Java copies the reference, not the list. The field and the original variable can then reach the same object.

`final` on a variable prevents reassignment after initialization. For a primitive, which stores a value directly, that fixes the value in the variable. For a reference, it fixes which object the variable refers to. Whether that object can change depends on what operations the object and its other aliases allow.

```mermaid
flowchart LR
    H["Handler list variable"] --> L["Shared ArrayList"]
    F["Plan final field"] --> L
    H --> C["clear through handler"]
    C --> L
    L --> W["Worker can read zero stops"]
```
1. `Handler list variable` holds a reference to `Shared ArrayList`, the list containing the two accepted stops.
2. `Plan final field` receives a copy of that reference. Both variables now refer to `Shared ArrayList`; assigning the field did not make a second list.
3. `clear through handler` calls `clear()` using `Handler list variable`. This changes the existing `Shared ArrayList` without reassigning either variable.
4. `Worker can read zero stops` because the plan still refers to the list the handler cleared. In the single-threaded demo, the read after `clear()` sees an empty list. In the queued scenario, the earlier enqueue does not guarantee that the worker sees the later clear.

Save this example as `FinalReferenceDemo.java`. It reproduces the failure in one thread. There is no need for unlucky scheduling: the two references are enough.

```java
package com.example.delivery;

import java.util.ArrayList;
import java.util.List;

public final class FinalReferenceDemo {
    private static final class AliasedPlan {
        private final List<String> stops;

        private AliasedPlan(List<String> stops) {
            this.stops = stops; // Wrong: this keeps the caller's list.
        }

        private List<String> stops() {
            return stops;
        }
    }

    public static void main(String[] args) {
        final int acceptedStopCount = 2;
        final var requestStops = new ArrayList<>(List.of("North Hub", "Market Street"));
        var plan = new AliasedPlan(requestStops);

        requestStops.clear(); // Legal: the variable still refers to the same list.

        System.out.println(acceptedStopCount);
        System.out.println(plan.stops());
    }
}
```

```text
2
[]
```

The `final` field is doing its job. A second assignment to `this.stops` would be illegal, just as a second assignment to `requestStops` would be illegal. Neither restriction says that `clear()` is illegal on an `ArrayList`. The plan also returns the shared list, so a caller could make the same mistake from the other direction by calling `plan.stops().clear()`.

Java gives `final` a different meaning on declarations that are not variables. A `final` method cannot be overridden by a subclass, which means a subclass cannot supply a replacement implementation of that method. A `final` class cannot be extended at all. Neither rule stops a method from writing to a field or modifying a list. For an immutable class, making the class `final` is useful because it closes off one way of changing the behavior callers observe. The class still has to protect its own state.

**Key points**
- A `final` primitive variable keeps its value; a `final` reference variable keeps its reference.
- Assigning a reference does not copy the object it refers to.
- A `final` class cannot be extended; a `final` method cannot be overridden.
- Immutability depends on which changes callers can observe, not on how often `final` appears.

## Building an Immutable Delivery Plan

Start with the contract: a plan has a non-blank order ID and a nonempty list of stops, every one of which must be non-blank. The stops are the ones accepted at construction, in the order they were accepted. An operation that adds a stop must return a new plan. These rules tell you which state to capture, which state to validate, and which changes must never affect an existing instance.

Use a *defensive copy* when a caller passes in mutable data you need to keep. A defensive copy separates what your object retains from subsequent changes made through the caller’s reference. For a list of strings, `List.copyOf` fits: it returns an unmodifiable list in iteration order, rejects null elements, and does not reflect later structural changes to the input list. It may reuse a suitable unmodifiable list instead of allocating a new one. The contract you need is independence from later changes, not a new object identity.

```mermaid
flowchart LR
    R["Request stops"] --> C["List.copyOf"]
    C --> V["Validate captured stops"]
    V --> P["DeliveryPlan"]
    P --> S["stops returns captured list"]
    P --> A["withAddedStop builds new plan"]
```
1. `Request stops` comes from the caller. It is input to the constructor, not a list the plan should retain directly.
2. `List.copyOf` captures the stop references in order and returns a list callers cannot modify.
3. `Validate captured stops` checks the actual list the plan will keep. The constructor rejects an empty list or a blank stop.
4. `DeliveryPlan` stores the validated list. It has no setter and no method that modifies that list.
5. `stops returns captured list` gives readers access without copying on every call. The returned list is unmodifiable, and `String` elements cannot change.
6. `withAddedStop builds new plan` uses a temporary mutable list to assemble the next version. The new plan keeps its own unmodifiable list; the original plan keeps its existing one.

Save this as `DeliveryPlan.java`. The constructor checks business rules before returning, so callers cannot get a successfully constructed plan with invalid stops.

```java
package com.example.delivery;

import java.util.ArrayList;
import java.util.List;
import java.util.Objects;

public final class DeliveryPlan {
    private final String orderId;
    private final List<String> stops;

    public DeliveryPlan(String orderId, List<String> stops) {
        this.orderId = requireText(orderId, "orderId");
        List<String> capturedStops = List.copyOf(stops); // Capture before validating the contents.

        if (capturedStops.isEmpty()) {
            throw new IllegalArgumentException("At least one stop is required");
        }

        for (String stop : capturedStops) {
            requireText(stop, "stop");
        }

        this.stops = capturedStops;
    }

    public String orderId() {
        return orderId;
    }

    public List<String> stops() {
        return stops;
    }

    public DeliveryPlan withAddedStop(String stop) {
        var nextStops = new ArrayList<>(stops);
        nextStops.add(stop);
        return new DeliveryPlan(orderId, nextStops); // The original plan stays unchanged.
    }

    private static String requireText(String value, String name) {
        Objects.requireNonNull(value, name);
        if (value.isBlank()) {
            throw new IllegalArgumentException(name + " must not be blank");
        }
        return value;
    }
}
```

The constructor validates the captured list rather than checking the caller’s list and copying it later. That way the list it checks is the list it stores. This is not a promise that copying from an `ArrayList` is safe while another thread is changing that list. The caller still needs to supply a stable input during construction.

Save the following as `DeliveryPlanDemo.java`. It checks the two places mutable state could cross the boundary: the list handed *in* and the list handed *out*. It also checks that adding a stop leaves the original plan intact.

```java
package com.example.delivery;

import java.util.ArrayList;
import java.util.List;

public final class DeliveryPlanDemo {
    private DeliveryPlanDemo() {
    }

    public static void main(String[] args) {
        var requestStops = new ArrayList<>(List.of("North Hub", "Market Street"));
        var accepted = new DeliveryPlan("ORD-42", requestStops);

        requestStops.clear();
        if (!accepted.stops().equals(List.of("North Hub", "Market Street"))) {
            throw new AssertionError("Changing the input changed the accepted plan");
        }

        try {
            accepted.stops().add("Unapproved Stop");
            throw new AssertionError("The plan exposed a modifiable list");
        } catch (UnsupportedOperationException expected) {
            System.out.println("Returned stops reject changes");
        }

        var revised = accepted.withAddedStop("South Depot");
        if (accepted.stops().size() != 2 || revised.stops().size() != 3) {
            throw new AssertionError("Adding a stop must leave the original intact");
        }

        System.out.println(accepted.stops());
        System.out.println(revised.stops());
    }
}
```

```text
Returned stops reject changes
[North Hub, Market Street]
[North Hub, Market Street, South Depot]
```

Notice what the code does **not** copy: the strings. `List.copyOf` is a *shallow copy*: it captures the element references, not new independent copies of every element. That is sufficient here because a `String` cannot be edited in place. If your list contains mutable objects, an unmodifiable list alone will not give you an immutable plan.

**Key points**
- Write down what must remain true after construction, then enforce it in the constructor.
- Copy mutable inputs before retaining them and validate the data you actually keep.
- Returning an unmodifiable list directly is safe here because its elements are immutable too.
- A change operation can use mutable temporary data while still returning an immutable result.

## Under the Hood

Follow `new DeliveryPlan("ORD-42", requestStops)` from source code to the worker. Three mechanisms matter: the compiler checks that `final` is used correctly, the constructor captures and checks the data, and a queue transfers the completed plan to another thread. They solve different problems; none substitutes for the others.

The first step happens at build time. `javac` checks *definite assignment* before reads of local variables and reads of blank final fields covered by the rules. It checks *definite unassignment* before allowing an assignment to a blank final variable. `orderId` and `stops` are *blank final fields*: their declarations do not initialize them. The constructor must assign each of them on every path that completes normally. A path that throws because the input is invalid does not have to finish those assignments.

In the class file, a final field carries the `ACC_FINAL` flag. The bytecode instructions that store and read an instance field are `putfield` and `getfield`. The `stops()` accessor is a field read and a return; the compiler does not generate a defensive copy for it. The list is safe to return because of the code you wrote in the constructor and because of the type of its elements, not because of the field flag.

At run time, `new` creates a `DeliveryPlan` instance, and the constructor runs on the request thread. Before the constructor assigns the two reference fields, they have their default value, `null`. On the successful path, the constructor stores the checked ID, calls `List.copyOf`, validates the result, and stores that list in `stops`. The `ArrayList` supplied by the caller remains a separate object. With this mutable input, the unmodifiable result has its own list structure, but its entries refer to the same `String` objects. Nothing about this construction needs a worker thread or a lock around each field assignment.

*Publication* means making an object reference available to another thread. In this example the producer publishes the plan through a `BlockingQueue`, a queue whose `put` can wait for room and whose `take` can wait for an item. `ArrayBlockingQueue` is a bounded implementation: it stores entries in a fixed-size array, advances insertion and removal positions as entries move through it, and uses a lock to coordinate those operations. It stores references. It does not serialize or copy the plan.

```mermaid
sequenceDiagram
    participant R as Request
    participant P as Plan
    participant L as List
    participant Q as Queue
    participant W as Worker
    R->>P: Construct with request stops
    P->>L: List.copyOf input
    L-->>P: Return unmodifiable list
    P->>P: Validate and store stops
    P-->>R: Constructor returns
    R->>Q: put plan
    W->>Q: take plan
    Q-->>W: Return same plan
    W->>P: Read stops
    P-->>W: Return captured list
```
1. `Request` constructs `Plan` on the request thread. The constructor starts by checking and storing the order ID.
2. `Plan` calls `List.copyOf` on `List`, the Java interface providing the copy operation. The input is the caller’s `ArrayList`.
3. `List` returns an unmodifiable list whose contents will not track later structural changes to the input. It retains the stop strings in their original order.
4. `Plan` validates the captured stops and stores the list in its `final` field.
5. `Plan` finishes construction and `Request` gets the reference produced by the `new` expression. No other thread received the plan while its constructor was running.
6. `Request` calls `put` on `Queue`. The queue stores the completed plan reference; if the queue were full, `put` would wait for room.
7. `Worker` calls `take` on `Queue` on a different thread. The diagram shows `put` first; if the worker arrives first, `take` can wait for an item.
8. `Queue` returns the same `Plan` to `Worker`. The queue’s thread-safety guarantee makes the producer’s writes before `put` visible to the consumer after `take`.
9. `Worker` calls `stops()` on `Plan` to read the stop list.
10. `Plan` returns the captured list. There is no copy at read time and no plan state changes as a result of the read.

The Java Memory Model, which defines what writes one thread is guaranteed to see from another, gives final fields an extra initialization guarantee. At constructor exit, a *freeze action* applies to final fields written in that constructor. This is a rule about what later reads may observe, not an operation that makes a list unmodifiable. If the object is properly constructed and its reference does not escape during construction, a thread that later obtains the reference is guaranteed to see the initialized final fields, including the state established by construction for objects reached through those fields. This does not make later mutations safe or guarantee that another thread will discover the reference in the first place.

Do not turn that special guarantee into a handoff strategy. Use a queue or another mechanism with a documented thread-safety guarantee. The `BlockingQueue` guarantee is broader than `final`: actions in the producer before placing the item in the queue *happen-before* actions in the consumer after it accesses or removes that item. Here, *happens-before* is the ordering rule that makes the earlier writes visible to the later reader. Even a mutable object can be handed off safely through a queue; it is what happens **after** the handoff that determines whether ongoing mutation needs more coordination.

Save this example as `PlanHandoffDemo.java`. The worker can run before or after the producer puts the plan in the queue. Clearing the original list after `put` cannot affect either outcome because the worker never reads that list.

```java
package com.example.delivery;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;

public final class PlanHandoffDemo {
    private PlanHandoffDemo() {
    }

    public static void main(String[] args) throws InterruptedException {
        BlockingQueue<DeliveryPlan> queue = new ArrayBlockingQueue<>(1);
        var requestStops = new ArrayList<>(List.of("North Hub", "Market Street"));
        var accepted = new DeliveryPlan("ORD-42", requestStops);

        Thread worker = Thread.ofPlatform().name("dispatch-worker").start(() -> dispatch(queue));
        queue.put(accepted); // Publish the completed plan through the queue.
        requestStops.clear();
        worker.join();
    }

    private static void dispatch(BlockingQueue<DeliveryPlan> queue) {
        try {
            DeliveryPlan plan = queue.take();
            System.out.println(plan.orderId() + ": " + plan.stops());
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }
}
```

### See It Yourself

Put the four source files in `src/com/example/delivery/` and run the following with JDK 25. `javac` compiles the examples into `out`; `javap` reads the resulting class file without running the program.

```bash
javac -g --release 25 -d out src/com/example/delivery/*.java
javap -classpath out -p -c -v com.example.delivery.DeliveryPlan
java -cp out com.example.delivery.FinalReferenceDemo
java -cp out com.example.delivery.DeliveryPlanDemo
java -cp out com.example.delivery.PlanHandoffDemo
```

In `javap`, find `ACC_FINAL` on the `stops` field, `List.copyOf` and the field stores in the constructor, and `getfield` in `stops()`. Those are three different observations: field metadata, executable construction code, and a plain accessor. For the thread handoff, set a breakpoint on `queue.put(accepted)` and another on the print statement after `take()`. Inspect `accepted` on the request thread and `plan` on `dispatch-worker`. The queue passes the same plan reference, and the handoff demo prints `ORD-42: [North Hub, Market Street]`.

**Key points**
- The compiler checks assignment rules; `final` does not generate a copy or a lock.
- The constructor captures and validates the list on the request thread.
- Final-field initialization guarantees require proper construction; do not publish `this` from a constructor.
- The queue transfers a reference and provides visibility; the immutable plan prevents later changes to its contents.

## Production Pitfalls and Costs

A common shortcut is an *unmodifiable view*, a wrapper that rejects changes made through the wrapper but reads from the original collection. `Collections.unmodifiableList` is useful when readers should see live updates but should not make those updates themselves. It is the wrong operation when a delivery worker must see what was accepted at a particular point in time.

```mermaid
flowchart LR
    R["Request list"] --> V["Unmodifiable view"]
    R --> S["Captured list"]
    C["Caller clears request list"] --> R
    V --> E["View reads zero stops"]
    S --> T["Captured list reads two stops"]
```
1. `Request list` provides the two stops to both the view and the copy operation.
2. `Unmodifiable view` delegates reads to `Request list`. Rejecting changes through the wrapper does not disconnect it from the source.
3. `Captured list` records the two element references without depending on the source list’s later contents.
4. `Caller clears request list` changes `Request list` through the caller’s own reference.
5. `View reads zero stops` because `Unmodifiable view` still reads from the now-empty source.
6. `Captured list reads two stops` because `Captured list` kept the original entries.

Save this as `ListBoundaryDemo.java`. The two list results both reject writes through their own references, but only one preserves the accepted stops.

```java
package com.example.delivery;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

public final class ListBoundaryDemo {
    private ListBoundaryDemo() {
    }

    public static void main(String[] args) {
        var requestStops = new ArrayList<>(List.of("North Hub", "Market Street"));

        List<String> view = Collections.unmodifiableList(requestStops); // Wrong for a snapshot.
        List<String> captured = List.copyOf(requestStops); // Right for independent list contents.

        requestStops.clear();

        System.out.println(view.size());
        System.out.println(captured.size());
    }
}
```

```text
0
2
```

The next trap is a list of mutable elements. Suppose the API now accepts a `StopDraft` whose name can change. Copying the outer list protects its size and order, but `setName` still changes the object at each aliased position. You need to capture the values that belong in the plan, not just the containers around them. Here, capturing each draft’s `String` name is enough. If a stop also needs coordinates or a delivery window, capture those values too using types whose state cannot change.

Save this as `StopSnapshotDemo.java`. The conversion assumes the caller does not mutate the drafts while their names are being read.

```java
package com.example.delivery;

import java.util.ArrayList;
import java.util.List;

public final class StopSnapshotDemo {
    private static final class StopDraft {
        private String name;

        private StopDraft(String name) {
            this.name = name;
        }

        private String name() {
            return name;
        }

        private void setName(String name) {
            this.name = name;
        }
    }

    private StopSnapshotDemo() {
    }

    public static void main(String[] args) {
        var draft = new StopDraft("North Hub");
        var incoming = new ArrayList<>(List.of(draft));

        List<StopDraft> shallow = List.copyOf(incoming); // Wrong: the draft remains shared.
        var names = new ArrayList<String>(incoming.size());
        for (StopDraft stop : incoming) {
            names.add(stop.name()); // Capture the immutable value, not the mutable draft.
        }
        var accepted = new DeliveryPlan("ORD-42", names);

        draft.setName("East Hub");

        System.out.println(shallow.getFirst().name());
        System.out.println(accepted.stops().getFirst());
    }
}
```

```text
East Hub
North Hub
```

Arrays need the same boundary on the way in and the way out. A `final byte[]` field keeps pointing at one array, but bytes in that array are writable. If the bytes belong to an immutable value, clone the input and clone again when returning raw bytes. Or provide only operations that read individual values, so you never expose the array itself.

```java
package com.example.delivery;

import java.util.Objects;

public final class LabelBytes {
    private final byte[] content;

    public LabelBytes(byte[] content) {
        this.content = Objects.requireNonNull(content, "content").clone(); // Copy on input.
    }

    public int length() {
        return content.length;
    }

    public byte[] toByteArray() {
        return content.clone(); // Copy on output.
    }
}
```

Copying has a cost. Capturing a mutable list of `n` stops takes work proportional to `n` and allocates storage for its references. `withAddedStop` builds a temporary list, then the constructor captures and checks its contents. One revision of a small dispatch plan is straightforward. Appending thousands of stops by repeatedly calling `withAddedStop` copies increasingly long lists, making total work grow roughly with the square of the final stop count. For bulk input, accumulate stops in a mutable list owned by one thread and construct the plan once.

Under load, frequent revisions can increase allocation enough that the garbage collector, which reclaims unreachable objects, has more work to do. Queued plans are still reachable, so their memory cannot be reclaimed while they wait. A queue sized only by plan count can hold very different amounts of data depending on the number of stops per plan. Bound the number of queued plans, enforce an appropriate maximum plan size, and choose what the service should do when the queue fills. The demo uses `put`, which would wait for room if the queue were full, but its only insertion starts with an empty queue. On a request thread in production, waiting without a defined limit can consume request capacity while the worker falls behind.

**Key points**
- An unmodifiable view prevents writes through the wrapper; it does not isolate reads from mutations to the source.
- Copying a list does not copy its elements; capture immutable values from mutable elements.
- Protect mutable arrays on both sides of the API or do not expose them at all.
- Batch changes before taking a snapshot, and bound how much data can wait in the queue.

## What Immutability Is NOT

```mermaid
flowchart TD
    I["Is the plan immutable"] --> F["Check final declarations"]
    I --> U["Check exposed values"]
    I --> S["Check shared update workflow"]
    F --> A["Fixed reference can point to mutable data"]
    U --> B["Read-only access can reveal changes"]
    S --> C["Fixed plans do not coordinate replacements"]
```
1. `Is the plan immutable` asks whether a reader can observe a change to the same plan after its constructor completes.
2. `Check final declarations` examines which variables cannot be reassigned and which classes or methods cannot be extended or overridden. `Fixed reference can point to mutable data` is why those declarations alone do not answer the question.
3. `Check exposed values` follows the objects a caller can get back, including list elements. `Read-only access can reveal changes` because an unmodifiable view can still report changes made elsewhere.
4. `Check shared update workflow` separates immutable plans from the mutable place the service uses to store the current plan. `Fixed plans do not coordinate replacements` because two threads can still compete to replace that reference.

### Not a Modifier You Apply to an Object

Java has no `immutable` modifier. The earlier `AliasedPlan` is a `final` class with a `private final` list field, yet clearing `requestStops` changes what its accessor returns. Read `final` as a specific language rule, not as a certificate for the whole object. The test is what a caller can observe after construction, including through aliases the caller already holds.

### Not a Live View With Writes Disabled

A *snapshot* is a captured state that does not track subsequent changes to its source. A live view represents the source as it is now. Either can be useful. A dispatch queue typically wants a snapshot so the accepted stops do not change while the job waits. A screen that intentionally reflects ongoing edits may want a live view instead, provided access to the underlying data is coordinated. A method named `stops()` does not communicate which contract callers are getting; document it when the distinction matters.

### Not a Transaction Around Shared Updates

Suppose two dispatchers both read the current two-stop plan. One creates a version with `South Depot`; the other creates a version with `West Yard`. If both simply write their version back, the last write can erase the first dispatcher’s addition. Every plan involved is immutable. The bug is in the read, derive, and replace sequence.

If both callers really should update one in-memory slot, use an operation that ties the replacement to the value it read. `AtomicReference` holds an object reference and supplies atomic operations, meaning a change to that slot is not observed as a partial operation. Its `updateAndGet` can reapply the update function after a competing change, so keep that function free of side effects such as sending a message or charging a card.

```java
package com.example.delivery;

import java.util.Objects;
import java.util.concurrent.atomic.AtomicReference;

public final class CurrentPlan {
    private final AtomicReference<DeliveryPlan> current;

    public CurrentPlan(DeliveryPlan initial) {
        this.current = new AtomicReference<>(Objects.requireNonNull(initial, "initial"));
    }

    public DeliveryPlan get() {
        return current.get();
    }

    public DeliveryPlan addStop(String stop) {
        return current.updateAndGet(plan -> plan.withAddedStop(stop)); // May retry the function.
    }
}
```

The `final` field keeps the same `AtomicReference` object, while the reference stored *inside* that object changes. This example deliberately combines a mutable holder with immutable plans. It coordinates competing replacements in one process, not updates across multiple services or database records. It also does not decide which of two simultaneous additions should appear first; that is a separate business rule.

**Key points**
- `final` constrains assignment or inheritance; immutability constrains observable state.
- A read-only view and a snapshot make different promises about future reads.
- Immutable values simplify sharing, but a shared slot still needs an update policy.
- An atomic update function can run more than once, so do not put side effects inside it.

## Putting It All Together

Draw the boundary at the moment the service accepts the delivery plan. Before that moment, a mutable list is a good fit: the handler can collect stops and edit them as it parses the request. After acceptance, the worker needs a stable plan, not a piece of the handler’s working memory. Capture the final list once, validate it, and send the resulting plan through the queue.

```mermaid
flowchart LR
    D["Mutable request draft"] --> C["Capture and validate"]
    C --> P["Accepted plan"]
    P --> Q["Queue handoff"]
    Q --> W["Worker uses accepted plan"]
    P --> R["Revision creates new plan"]
    R --> N["New plan for future work"]
```
1. `Mutable request draft` belongs to the request handler. The handler can edit it while preparing the order.
2. `Capture and validate` runs in the constructor. It makes the retained stop list independent of later draft edits and rejects invalid input.
3. `Accepted plan` holds the order ID and the stop list as they were accepted. Both are safe to read without changing them.
4. `Queue handoff` publishes the completed plan reference to the worker through an operation designed for cross-thread transfer.
5. `Worker uses accepted plan` reads the version it received, even if the handler reuses the draft or a dispatcher later creates a different plan.
6. `Revision creates new plan` uses `withAddedStop` to build the next version without editing `Accepted plan`.
7. `New plan for future work` becomes available to whichever part of the service chooses the plan for the next job. It does not silently replace any job already in the queue.

That last distinction is a product decision, not a Java detail. If a driver must pick up reroutes that arrive after a job was queued, a snapshot alone is the wrong contract for that job. The service needs a way to notify the worker of a revision or ask it to fetch the current plan at a defined point. Keeping each plan immutable still helps: once the worker selects a version, its stops cannot change halfway through processing it.

When reviewing a class like this, trace ownership in both directions. Can a caller change something the constructor retained? Can a caller change something an accessor exposes? For a collection, ask those questions again about the elements. Then check the handoff separately: decide whether the reader should get the accepted version or a more recent one, and make the update path match that choice.

**Key points**
- Use mutable data while assembling a plan; capture an immutable plan when accepting it.
- Check aliases at construction, at accessors, and inside collections.
- Publish the completed plan through a defined handoff instead of sharing a live draft.
- Make revisions explicit so readers know whether they are processing an accepted or a newer plan.
