# Composite

Your shipping endpoint takes a manifest, a record of what the warehouse packed, and computes the weight to print on a label. For months, every manifest described one carton containing sealed parcels. The endpoint added the empty carton's weight to the weight of each parcel. That was the whole calculation.

Then the warehouse put a smaller carton inside a larger one. The old calculation still visited the immediate contents, so it counted the smaller carton's shell but missed the two parcels inside it. The endpoint returned `750 g` for a shipment that weighed `1700 g`. Nothing threw an exception; the number just looked plausible.

You could teach the endpoint to inspect a second level, but that would make the next packing change another endpoint change. Instead, give every shipment part the same operation: report your full weight. A parcel reports its measured weight. A carton adds its empty weight to the full weight reported by each of its contents.

Now the label endpoint asks the outer carton for its weight, while a warehouse screen can ask the inner carton the same question. Neither caller needs to know how many levels the answer covers. The decision about how to compute it lives with the part that receives the request.

**Composite is a structural pattern that gives individual objects and groups of objects in a tree the same operation, so callers can work with either without inspecting their structure.**

## One Operation at Any Level

A **tree** organizes parts under a single starting part, the **root**. The parts immediately inside another part are its **children**. In this model, a **leaf** is a part that cannot contain other parts, such as a sealed parcel. A **branch** can contain children, even if it currently has none. A **subtree** is any selected part together with everything below it.

The operation must have the same meaning wherever you start: “How much does this part weigh, including whatever it contains?” A carton's empty weight is called its **tare weight**. Tare is one contribution to full weight, not a substitute for it.

```mermaid
flowchart TD
    Outer["Outer carton: 200 g tare"]
    First["Parcel A: 450 g"]
    Inner["Inner carton: 100 g tare"]
    Second["Parcel B: 350 g"]
    Third["Parcel C: 600 g"]
    Outer --> First
    Outer --> Inner
    Inner --> Second
    Inner --> Third
```

1. **Outer carton: 200 g tare** is the root. It contributes `200 g` before any of its contents are counted.
2. The first child of **Outer carton: 200 g tare** is **Parcel A: 450 g**, which contributes `450 g` and has no children to inspect.
3. The second child of **Outer carton: 200 g tare** is **Inner carton: 100 g tare**. The inner carton contributes its own `100 g`, but its full weight also includes both of its children.
4. The first child of **Inner carton: 100 g tare** is **Parcel B: 350 g**, which contributes `350 g`.
5. The second child of **Inner carton: 100 g tare** is **Parcel C: 600 g**, which contributes `600 g`. The inner carton totals `1050 g`, and the outer carton totals `1700 g`.

Here is the old calculation expressed against the new data model. It is useful as a comparison because it handles both kinds of immediate children and still gets the answer wrong. The bug is not a missing case in the `switch`; it is that the caller asks the wrong question when it reaches a carton.

```java
package com.example.shipping;

public final class DirectChildWeight {
    private DirectChildWeight() {
    }

    public static long calculate(Carton carton) {
        long total = carton.tareGrams();
        for (ShipmentPart child : carton.children()) {
            long directWeight = switch (child) {
                case Parcel parcel -> parcel.weightGrams();
                case Carton nested -> nested.tareGrams(); // Drops all nested contents.
            };
            total = Math.addExact(total, directWeight);
        }
        return total;
    }
}
```

The code gets `200 + 450 + 100 = 750`. You could fix this particular method by making its carton case call itself. But then the courier integration, warehouse screen, and any other caller either depend on that separate traversal or risk writing their own. When full weight is an operation that already belongs to both parcels and cartons, put it on their common type. The caller selects the part; the selected part determines how to answer.

This design pays off when callers have a real reason to start at different levels or when nesting is already part of the business model. If the business guarantees a flat packing list and only needs one total, a list and a sum are simpler. A tree adds rules about how parts can be grouped, and you should not take on those rules just to use a pattern.

**Key points**
- Define the operation so it means the same thing on a leaf, a branch, and the root.
- A carton’s tare is its own contribution; its full weight includes its descendants.
- Keep nesting out of callers that only need a total.

## Building the Composite

The common type is `ShipmentPart`. Its contract is small: return the full weight in grams. `Parcel` and `Carton` both implement it. Only `Carton` has children, and those children are `ShipmentPart` values rather than parcels specifically. That choice lets a carton contain another carton without exposing a different operation to the caller.

```mermaid
classDiagram
    class ShipmentPart {
        <<interface>>
    }
    class Parcel
    class Carton
    ShipmentPart <|.. Parcel
    ShipmentPart <|.. Carton
    Carton --> "0..*" ShipmentPart : children
```

1. **ShipmentPart** is the interface that declares the full-weight operation.
2. The arrow from **Parcel** to **ShipmentPart** shows that `Parcel` implements `ShipmentPart`. Its `weightGrams()` method returns its measured weight.
3. The arrow from **Carton** to **ShipmentPart** shows that `Carton` implements `ShipmentPart`. Its `weightGrams()` method adds its tare to its children's full weights.
4. The `children` arrow from **Carton** to **ShipmentPart** says that a carton can contain zero or more parts. Each child can be a **Parcel** or another **Carton**.

The interface is **sealed**, which means Java restricts its direct implementations to the types named in `permits`. That is an explicit choice for a bounded shipping model, not a requirement of Composite. An ordinary interface is a better fit if independently developed code must supply new kinds of shipment parts.

```java
package com.example.shipping;

public sealed interface ShipmentPart permits Parcel, Carton {
    long weightGrams();
}
```

A record is a Java type that declares its stored components in its header. Java supplies a public accessor for each component unless you supply one yourself. Here the generated `weightGrams()` accessor has exactly the signature that `ShipmentPart` requires. The constructor rejects negative measurements before they can affect a quote.

```java
package com.example.shipping;

public record Parcel(long weightGrams) implements ShipmentPart {
    public Parcel {
        if (weightGrams < 0) {
            throw new IllegalArgumentException("Parcel weight must not be negative");
        }
    }
}
```

The carton accepts a list supplied by the code that builds the manifest. Merely storing that list would let the builder change the carton's contents later by editing the original list. `List.copyOf` gives the carton an unmodifiable snapshot of the supplied elements and rejects null children. It does not clone those children. That is sufficient here because both permitted part types are immutable: once constructed, their represented weight and contents cannot change through their public API.

```java
package com.example.shipping;

import java.util.List;

public record Carton(long tareGrams, List<ShipmentPart> children) implements ShipmentPart {
    public Carton {
        if (tareGrams < 0) {
            throw new IllegalArgumentException("Carton tare must not be negative");
        }
        children = List.copyOf(children); // Keep a snapshot, not the builder's list.
    }

    @Override
    public long weightGrams() {
        long total = tareGrams;
        for (ShipmentPart child : children) {
            total = Math.addExact(total, child.weightGrams()); // Ask for full weight.
        }
        return total;
    }
}
```

The important line is `child.weightGrams()`. A parcel returns a number directly. A carton uses the same rule on its own children. An empty carton still weighs its tare; there is no special convention for the caller to remember. The calculation uses integer grams so the examples require no rounding. If a device reports fractions of a gram, decide how to round at the measurement boundary rather than rounding once at every level of the tree.

Plain `long` addition can wrap when the result exceeds its range. In this model, that could turn a very large nonnegative weight into a negative one without an exception. `Math.addExact` throws `ArithmeticException` instead. That is a check on whether the number fits in Java, not a check on whether your carrier will accept it. The caller can apply a carrier limit after it has a valid total.

**Key points**
- Declare the shared operation on the component interface and keep child access on the branch.
- Let each branch call the shared operation on its children instead of checking their types.
- Snapshot child lists and use checked arithmetic so bad totals do not silently escape.

## Under the Hood

The demo's `weigh` method accepts a `ShipmentPart` and calls `part.weightGrams()`. At compile time, the compiler checks the call against the interface. At run time, the JVM selects the implementation for the object receiving the call. Starting with the outer carton, the calls and returns occur in this order:

```mermaid
sequenceDiagram
    participant App as Label app
    participant Outer as Outer carton
    participant First as Parcel A
    participant Inner as Inner carton
    participant Packed as Parcels B and C
    App->>Outer: Ask for weight
    Outer->>First: Ask for weight
    First-->>Outer: Return 450 g
    Outer->>Inner: Ask for weight
    Inner->>Packed: Ask Parcel B for weight
    Packed-->>Inner: Parcel B returns 350 g
    Inner->>Packed: Ask Parcel C for weight
    Packed-->>Inner: Parcel C returns 600 g
    Inner-->>Outer: Return 1050 g
    Outer-->>App: Return 1700 g
```

1. **Label app** calls `weightGrams()` on **Outer carton** through a `ShipmentPart` reference. **Outer carton** starts its local total at `200 g`.
2. **Outer carton** asks **Parcel A**, its first child, for its full weight.
3. **Parcel A** reads its stored `450 g` and returns it to **Outer carton**, which adds it to reach `650 g`.
4. **Outer carton** asks **Inner carton**, its second child, for its full weight. **Outer carton** keeps its `650 g` subtotal while **Inner carton** starts a separate total at `100 g`.
5. **Inner carton** asks Parcel B for its weight. **Parcels B and C** share one diagram lane, but they are two distinct objects.
6. Parcel B returns `350 g` to **Inner carton**, which adds it to reach `450 g`.
7. **Inner carton** asks Parcel C for its weight. It reaches this child only after the previous call returns.
8. Parcel C returns `600 g` to **Inner carton**, which adds it to reach `1050 g`.
9. **Inner carton** has no children left to visit, so it returns `1050 g` to **Outer carton**. **Outer carton** adds that amount to its earlier `650 g`.
10. **Outer carton** has no children left either, so it returns `1700 g` to **Label app**. The application gets one number, not a list it must finish summing.

**Compilation and construction are separate.** `javac` compiles the interface and records and supplies the record members that you did not write, including `Parcel.weightGrams()`. None of that creates a shipping manifest. In the demo, the JVM starts the program and `main` constructs the objects at run time, assembling inner parts before the carton that refers to them. In a backend, a request or a stored manifest would supply those values. There is no startup registration step for this pattern.

**Dispatch happens at each interface call.** In the compiled demo, the call through the `ShipmentPart` parameter uses the JVM instruction `invokeinterface`. When the receiver is a `Parcel`, the selected method is the generated record accessor, which reads the stored `long`. When the receiver is a `Carton`, the selected method runs the loop shown in the source. That loop also calls through a `ShipmentPart` reference, so the same instruction can reach either implementation on successive iterations. A JVM may optimize calls it can resolve, but the required behavior stays the same.

**The list does not execute the traversal.** Each carton's enhanced `for` loop obtains an `Iterator` from its `List` and takes one child at a time. The list supplies references in order; the loop decides what to call on each reference. There is no separate task queue, query, or worker per child. In a synchronous label handler, the thread that enters `weightGrams()` performs the entire calculation.

**The active calls remember where to return.** A call frame is the execution state for one active method invocation. During a nested call, the parent invocation still has its own subtotal and its position in the child list. Once the child returns, the parent adds the result and resumes its loop. This is recursion: a carton can reach another invocation of the same method before its own invocation finishes. A parcel, or a carton whose loop has no children left, returns without making another child call.

A successful calculation takes `O(n)` time for `n` part occurrences in the selected subtree, including the root: it visits each occurrence once. If the longest path from the selected root to any part contains `h` parts, the calculation uses `O(h)` active traversal state. Width raises the number of visits, while depth raises the number of calls that can be active at once. Two manifests with the same number of parts can therefore put very different pressure on the thread's stack.

### See It Yourself

Save each Java block as its named type under `src/com/example/shipping/`. Once all the types in the lesson are in place, compile them with JDK 25 and inspect the instructions with `javap`:

```bash
mkdir -p out
javac --release 25 -d out src/com/example/shipping/*.java
javap -classpath out -c -p \
  com.example.shipping.ManifestDemo \
  com.example.shipping.Carton \
  com.example.shipping.Parcel
```

In `ManifestDemo.weigh`, look for `invokeinterface` targeting `ShipmentPart.weightGrams`. In `Carton.weightGrams`, look for the iterator calls, another call to `ShipmentPart.weightGrams`, and the static call to `Math.addExact`. In `Parcel.weightGrams`, look for `getfield`, the instruction that reads the record's stored weight. If you prefer a debugger, set a method-entry breakpoint on `Carton.weightGrams()` and resume to the second hit. The call stack shows the inner carton invocation above the still-active outer one.

**Key points**
- The receiver’s run-time type selects the implementation of the common operation.
- The parent resumes its loop only after a child returns its full result.
- Traversal costs grow with the number of parts, and recursive stack use grows with depth.

## Production Limits

A tree built by your own packing code may have a known maximum size. A manifest submitted by a client does not have that guarantee. A deeply nested chain can exhaust the Java stack and throw `StackOverflowError`. A shallow carton with a very large number of children can occupy a request thread for too long without ever approaching that stack limit. Enforce both a maximum depth and a maximum number of part occurrences.

```mermaid
flowchart TD
    Input["Manifest input"]
    Build["Validate and build"]
    Weigh["Compute weight within limits"]
    Label["Create label"]
    Refuse["Reject manifest"]
    Input --> Build
    Build -->|Accepted| Weigh
    Build -->|Invalid input| Refuse
    Weigh -->|Usable total| Label
    Weigh -->|Limit or overflow| Refuse
```

1. **Manifest input** enters **Validate and build**. Enforce byte, depth, and part-count limits while reading so you can reject oversized input without building the full tree. Discard any partial state on rejection.
2. When **Validate and build** accepts the input, **Compute weight within limits** walks the resulting parts and calculates a checked total.
3. When **Validate and build** finds invalid input, it sends the request to **Reject manifest** before the application tries to weigh it.
4. When **Compute weight within limits** has a usable total, **Create label** uses that total. Check any carrier weight limit before taking this step.
5. If **Compute weight within limits** encounters a traversal limit or arithmetic overflow, it goes to **Reject manifest** rather than producing a label from a partial or wrapped result.

Calling `root.weightGrams()` directly is the right default for a tree whose shape you control. It is the wrong place to rely on input limits: the recursive method has no budget. For a manifest that has already been built, this alternative uses an explicit stack on the heap. A stack holds entries in last-in, first-out order. Here each entry is an iterator positioned at one level, so the traversal does not enqueue every child of a wide carton.

```java
package com.example.shipping;

import java.util.ArrayDeque;
import java.util.Deque;
import java.util.Iterator;
import java.util.List;

public final class BoundedWeight {
    private BoundedWeight() {
    }

    public static long calculate(ShipmentPart root, int maxDepth, int maxParts) {
        if (maxDepth < 1 || maxParts < 1) {
            throw new IllegalArgumentException("Limits must be positive");
        }

        Deque<Iterator<ShipmentPart>> levels = new ArrayDeque<>();
        levels.push(List.of(root).iterator());
        int seen = 0;
        long total = 0;

        while (!levels.isEmpty()) {
            Iterator<ShipmentPart> current = levels.peek();
            if (!current.hasNext()) {
                levels.pop();
                continue;
            }
            if (seen == maxParts) { // Refuse to visit a part beyond the budget.
                throw new IllegalArgumentException("Too many parts");
            }

            ShipmentPart part = current.next();
            seen++;
            switch (part) {
                case Parcel parcel -> total = Math.addExact(total, parcel.weightGrams());
                case Carton carton -> {
                    total = Math.addExact(total, carton.tareGrams());
                    if (!carton.children().isEmpty()) {
                        if (levels.size() == maxDepth) { // The root is at depth one.
                            throw new IllegalArgumentException("Manifest too deep");
                        }
                        levels.push(carton.children().iterator());
                    }
                }
            }
        }
        return total;
    }
}
```

This method counts occurrences, not just distinct Java objects. If a part appears in two child positions, both positions count against the budget and both contribute weight. The iterator at the top of `levels` supplies the next part. When the traversal enters a carton with children, it pushes their iterator and leaves the parent iterator in place. When that child list is exhausted, it pops the iterator and resumes the parent. This moves the `O(h)` traversal state off the Java call stack; it does not make that state free.

The `switch` here serves a different purpose from the one in `DirectChildWeight`. This method owns the traversal because it must enforce limits across the entire walk. It adds a carton's tare and explicitly schedules the carton's children. In the normal `weightGrams()` method, the carton owns those two steps together. Both calculations produce the same total for an accepted manifest whose weight fits in a `long`, because contributions are nonnegative and every occurrence is counted once. Keep the bounded walk at the boundary that needs it; do not copy its structural logic into each caller.

A traversal budget cannot protect memory already spent parsing the request or copying a huge child list. Set a byte limit and enforce depth and part limits as you read imported data. Also decide what a repeated physical parcel identifier means. In this model, two parcels of equal weight are not necessarily the same physical parcel, so neither weight equality nor Java object identity is a reliable duplicate check. Validate physical identifiers at import if the business requires each parcel to be packed once.

Finally, immutable does not mean cheap to weigh repeatedly. Every uncached call walks the selected subtree again. Under load, a quote screen that requests the same total several times can spend more CPU repeating that work than creating labels. Start by computing the weight once per operation and passing the result to the code that needs it. Consider storing totals only if repeated reads justify the extra state and you can tie each total to the exact manifest version it describes.

**Key points**
- Bound depth and part count separately, and enforce input limits before allocating the full tree.
- An explicit stack avoids recursive stack growth but still consumes memory and CPU.
- Publish a label only after validation and checked summation both succeed.

## What Composite Is NOT

The fact that one object refers to another is not enough to identify Composite. Start with what those references mean and what the caller expects the operation to do.

```mermaid
flowchart TD
    Question["What does the structure mean?"]
    Tree["Tree with a shared operation"]
    Wrapper["One wrapped object with added behavior"]
    Graph["Shared identity or cycles matter"]
    Mixed["Operations differ by part"]
    Question --> Tree
    Question --> Wrapper
    Question --> Graph
    Question --> Mixed
```

1. **What does the structure mean?** asks whether the relationships and the operation actually fit together.
2. **Tree with a shared operation** fits Composite: one operation applies to a selected part and accounts for the parts grouped below it.
3. **One wrapped object with added behavior** describes a wrapper whose job is to augment one call, not to combine a group's results.
4. **Shared identity or cycles matter** means the relationships form a graph whose traversal rules must be decided explicitly.
5. **Operations differ by part** means some methods should stay on specific types rather than being forced into a shared interface.

### Not a Wrapper That Adds Behavior

A decorator wraps one object and adds behavior while preserving the wrapped object's interface. A timer around a weight operation would be a wrapper: it records elapsed time and returns the wrapped part's result. A carton instead represents a real grouping of shipment parts. It contributes its own tare and combines the results of zero or more children. A carton with one child is still a grouping, not a timer or any other wrapper around that child.

### Not an Arbitrary Graph Traversal

A **graph** is a set of objects connected by references. A tree is one restricted kind of graph: each non-root placement has one parent, and following child links never leads back to the same placement. With the constructors shown here, a new carton can only refer to already constructed parts, and its child list cannot be edited later. You cannot introduce a cycle through that construction API.

Imported records can tell a different story. Two records might reference the same parcel identifier, or one carton record might name an ancestor as a child. Resolve and validate those relationships before building the tree. Adding a generic “already visited” set to the weight method would change its meaning: two placements of the same object could start contributing only once. If distinct physical identity is central to the operation, model and validate that identity rather than guessing from references during summation.

### Not a Common Interface for Everything

A carton can list its contents; a sealed parcel cannot. Putting `children()` on `ShipmentPart` would make callers interpret an empty list as either “an empty carton” or “a part that cannot contain anything.” Putting `addChild()` there would be worse: the parcel would have to ignore the call or throw an exception for an operation the interface appeared to promise. Keep `weightGrams()` common because both types can honor it. Keep `children()` on `Carton` because only that type has contents to list.

**Key points**
- Composite combines results across parts; a wrapper adds behavior around one object.
- Shared identity and cycles need explicit rules rather than an accidental change to traversal.
- Share only the operations every implementation can honor.

## Putting It All Together

Run the example against three different starting parts: the outer carton, the inner carton, and a single parcel. Checking only the outer total can show that one manifest works. Checking all three starting points shows that the same caller can use the operation at any level. The demo also changes the builder's list after construction and verifies that the manifest keeps its original contents.

```mermaid
flowchart TD
    Demo["Manifest demo"]
    Direct["Direct-child check: 750 g"]
    Root["Root check: 1700 g"]
    Inner["Inner check: 1050 g"]
    Leaf["Parcel check: 450 g"]
    Bounded["Bounded check: 1700 g"]
    Refuse["Rejection checks"]
    Demo --> Direct
    Demo --> Root
    Demo --> Inner
    Demo --> Leaf
    Demo --> Bounded
    Demo --> Refuse
```

1. **Manifest demo** constructs the five parts and clears the builder's original child list. The carton keeps its snapshot.
2. **Direct-child check: 750 g** reproduces the old undercount, so you can see that this fixture actually exposes the bug.
3. **Root check: 1700 g** asks the outer carton for its full weight, including both carton shells and all three parcels.
4. **Inner check: 1050 g** uses the same caller with the inner carton, so the outer shell and Parcel A are excluded.
5. **Parcel check: 450 g** uses the same caller with Parcel A, which returns its stored measurement.
6. **Bounded check: 1700 g** verifies that the explicit traversal agrees with the normal operation when all five parts and three levels are allowed.
7. **Rejection checks** verify that a part limit of four, a depth limit of two, and a sum that exceeds `long` each fail instead of returning a total.

```java
package com.example.shipping;

import java.util.ArrayList;
import java.util.List;

public final class ManifestDemo {
    private ManifestDemo() {
    }

    public static void main(String[] args) {
        Parcel first = new Parcel(450);
        Carton inner = new Carton(100, List.of(new Parcel(350), new Parcel(600)));

        List<ShipmentPart> outerChildren = new ArrayList<>();
        outerChildren.add(first);
        outerChildren.add(inner);
        Carton outer = new Carton(200, outerChildren);
        outerChildren.clear(); // The constructed carton keeps its original children.

        expectWeight("Direct-child total", 750, DirectChildWeight.calculate(outer));
        expectWeight("Root total", 1_700, weigh(outer));
        expectWeight("Inner total", 1_050, weigh(inner));
        expectWeight("Parcel total", 450, weigh(first));
        expectWeight("Bounded total", 1_700, BoundedWeight.calculate(outer, 3, 5));

        expectFailure(IllegalArgumentException.class,
                () -> BoundedWeight.calculate(outer, 3, 4));
        expectFailure(IllegalArgumentException.class,
                () -> BoundedWeight.calculate(outer, 2, 5));
        expectFailure(ArithmeticException.class,
                () -> weigh(new Carton(Long.MAX_VALUE, List.of(new Parcel(1)))));
        System.out.println("Rejection checks passed");
    }

    private static long weigh(ShipmentPart part) {
        return part.weightGrams(); // Same call for a parcel or any carton.
    }

    private static void expectWeight(String label, long expected, long actual) {
        if (expected != actual) {
            throw new AssertionError(label + ": expected " + expected + ", got " + actual);
        }
        System.out.println(label + ": " + actual + " g");
    }

    private static void expectFailure(
            Class<? extends RuntimeException> expected, Runnable operation) {
        try {
            operation.run();
        } catch (RuntimeException exception) {
            if (expected.isInstance(exception)) {
                return;
            }
            throw exception;
        }
        throw new AssertionError("Expected " + expected.getSimpleName());
    }
}
```

After compiling the sources, run the demo:

```bash
java -cp out com.example.shipping.ManifestDemo
```

```text
Direct-child total: 750 g
Root total: 1700 g
Inner total: 1050 g
Parcel total: 450 g
Bounded total: 1700 g
Rejection checks passed
```

In the shipping service, select the relevant part and use the normal operation for a trusted tree or the bounded walk where the boundary requires it. Keep carrier policy and label creation outside the parts. If the warehouse starts packing another level of cartons tomorrow, the meaning of `weightGrams()` and the code that calls it do not change. The input limits still apply, and any change to those limits remains a decision at the boundary.

**Key points**
- Verify the same operation on the root, an interior branch, and a leaf.
- Use a nested fixture that makes a direct-child sum visibly wrong.
- Let the caller choose what to weigh and the boundary decide what it will accept.
