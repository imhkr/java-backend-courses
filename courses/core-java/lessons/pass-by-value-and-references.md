# Pass-by-Value and References

Your checkout service reserves two items from a stock count of ten. The first version passes the count, an `int`, to a helper that subtracts two. The helper sees eight, but back in checkout, the count is still ten. The subtraction worked. It just changed a different variable.

You try passing a `Stock` object instead. This time the helper updates the object's count, and checkout sees eight. An object is a class instance or an array; a reference is a value that identifies an object, or is `null` and identifies none. The caller and the helper now have separate variables that refer to the same `Stock` object.

Then you write a helper that assigns a fresh `Stock` to its parameter. A parameter is a variable declared by a method to receive an input. Inside the helper, the count is back to ten. Back in checkout, the original object still says eight.

The fix depends on what you meant to change: the count inside an existing object, or which object the caller uses. The first is a change to the object. The second requires the caller to assign a new reference. One rule explains both outcomes.

**Pass-by-value means Java initializes each method parameter with a copy of the argument value, whether that value is a primitive such as `10` or a reference to an object.**

## What Exactly Gets Copied?

An *argument* is the expression you write at the call site, such as `remaining` in `subtract(remaining, 2)`. Java evaluates the arguments from left to right before the method body runs. The new invocation gets its own parameters, initialized from those values. If the same method calls itself, each invocation still gets separate parameter variables.

A primitive value, such as an `int` or a `boolean`, is the number or truth value itself. Copy `10` to a parameter, and you have two variables with the value `10`. Subtract two from the parameter, and only that parameter holds `8`. There is no shared number for either variable to edit.

A reference value is different in what it identifies, not in how it is passed. Copy a reference to a parameter, and you have two variables that can reach the same object. Those variables are *aliases*: different ways to reach the same object. A *field* is a variable that belongs to an object in this example. Changing a field through either alias changes the one object. Assigning a reference to either alias changes only that variable.

```mermaid
flowchart LR
    A["Caller variable remaining = 10"] -->|"Copy 10"| B["Parameter remaining = 10"]
    C["Caller variable stock"] -->|"Copy reference"| D["Parameter stock"]
    C -->|"Refers to"| E["Stock object with remaining = 10"]
    D -->|"Refers to"| E
```
1. The caller variable `remaining = 10` supplies the value `10` to the parameter `remaining = 10`. The two variables can change independently.
2. The caller variable `stock` supplies its reference value to the parameter `stock`. This copies the reference, not the object.
3. The caller variable `stock` refers to the `Stock object with remaining = 10`. The caller can reach the count through that variable.
4. The parameter `stock` refers to that same `Stock object with remaining = 10`. A field change through the parameter is visible when the caller next reads the field in this single-threaded example.

Run the primitive case first. The helper that returns `void` correctly computes eight but never sends it back. The second helper returns the new count, and the caller stores it.

```java
package com.example.references;

public final class CountReservation {
    public static void main(String[] args) {
        int remaining = 10;

        subtractLocally(remaining, 2);
        System.out.println(remaining);

        remaining = subtract(remaining, 2);
        System.out.println(remaining);
    }

    private static void subtractLocally(int remaining, int quantity) {
        remaining -= quantity; // Assigns only the parameter.
        System.out.println(remaining);
    }

    private static int subtract(int remaining, int quantity) {
        return remaining - quantity; // The caller chooses where to store it.
    }
}
```

The three printed values are `8`, `10`, and `8`. The key line is not the subtraction. It is the caller's `remaining = subtract(remaining, 2)`. The method computes the result; the caller decides to replace its own value.

Read an assignment by looking at its left side. In `remaining = 8`, the destination is a variable named `remaining`. Inside the helper, that name denotes the parameter, even if the caller uses the same name. In `stock.remaining = 8`, the destination is a field on whichever object `stock` identifies. The dot changes where the write goes.

**Key points**
- Every Java method parameter receives a value, never access to the caller's variable.
- Copying a reference creates another way to reach the same object; it does not copy the object.
- A parameter assignment and a field assignment write to different places.

## Change the Object or Return a Replacement?

Suppose one checkout helper reserves units and another resets the count to ten. There are two reasonable meanings for “reset.” If every part of the current checkout should see the change on the same object, update its field. If the current checkout should switch to a fresh object while other holders keep the old one, return a replacement. The distinction is about *identity*: whether two references identify the very same object.

Here is the failed replacement alongside a field update and a working replacement. The nested `Stock` class keeps the example focused on where each assignment lands.

```java
package com.example.references;

public final class StockReservation {
    private static final class Stock {
        private int remaining;

        private Stock(int remaining) {
            this.remaining = remaining;
        }
    }

    public static void main(String[] args) {
        Stock stock = new Stock(10);
        Stock original = stock;

        reserve(stock, 2);
        System.out.println(stock.remaining);

        resetLocally(stock);
        System.out.println(stock.remaining);

        stock = reset(); // Rebinds the caller's variable.
        System.out.println(stock.remaining);
        System.out.println(original.remaining);
        System.out.println(stock == original);
    }

    private static void reserve(Stock stock, int quantity) {
        stock.remaining -= quantity; // Writes to the shared object's field.
    }

    private static void resetLocally(Stock stock) {
        stock = new Stock(10); // Rebinds only this parameter.
    }

    private static Stock reset() {
        return new Stock(10);
    }
}
```

The output is `8`, `8`, `10`, `8`, and `false`, each on its own line. For reference operands, `==` checks whether both values identify the same object or both are `null`. The last line is `false` because `stock` and `original` identify different objects, not because their counts differ. Two separately created `Stock` objects would still compare `false` with `==` if both held ten.

```mermaid
flowchart TD
    A["Start: stock and original refer to the first Stock"] -->|"reserve writes the field"| B["First Stock now holds 8"]
    B -->|"resetLocally assigns its parameter"| C["Caller stock still refers to the first Stock"]
    C -->|"Caller assigns the result of reset"| D["Caller stock refers to a fresh Stock holding 10"]
    C -->|"No assignment to original"| E["original still refers to the first Stock holding 8"]
```
1. At `Start`, the assignment to `original` copies the reference from `stock`. Both variables refer to the `first Stock`.
2. `reserve` receives a copy of that reference and writes the field. `First Stock now holds 8`, so the caller can read eight through either variable.
3. `resetLocally` assigns a fresh reference to its parameter. The `Caller stock still refers to the first Stock` because the assignment never targets the caller's variable.
4. `reset` returns a reference to a new object. The caller stores it, so `Caller stock refers to a fresh Stock holding 10`.
5. There is no assignment to `original` on either reset path. `original still refers to the first Stock holding 8`; replacing `stock` neither replaces nor resets that object.

An operation that changes an existing object has a *side effect*: it changes state beyond returning a result. A name like `reserve` can make that intent clear. An operation intended to give the caller a replacement should return it, and its name should make that result worth noticing. A `void` method that only reassigns its parameter does neither.

Use a field update when keeping the same object is part of the contract. Use a replacement when existing holders should not see the change. Returning a reference does not itself change any caller variable, and it does not guarantee a fresh object: that depends on what the method returns. In `reset`, `new Stock(10)` is what creates the fresh object.

**Key points**
- `stock = ...` replaces the value of a variable; `stock.remaining = ...` changes an object.
- A method can return a new reference, but the caller decides where to store it.
- Reassigning one alias does not reassign any other alias.

## Under the Hood

Follow `reserve(stock, 2)` from source code into the Java Virtual Machine, or JVM, which executes compiled Java. The Java compiler `javac` turns the source into class files containing *bytecode*: instructions for the JVM. It records the method's name and *descriptor*, the encoded parameter and return types. It does not create an invocation or allocate the checkout's `Stock` object while compiling the code.

At run time, consider the *frame*, the JVM's execution state for one method invocation. In the JVM's abstract model, each frame has local variable slots and an *operand stack*, a last-in, first-out working area for values that instructions consume and produce. The caller has its frame; `reserve` gets a separate one. This ordinary synchronous call runs on the same thread, the execution path already running `main`. Copying a reference does not start another thread or add a lock.

```mermaid
sequenceDiagram
    participant Caller as Caller
    participant JVM as JVM
    participant Callee as reserve
    participant Stock as Stock
    Caller->>JVM: Load stock and 2
    JVM->>Callee: Initialize parameter slots
    Callee->>Stock: getfield reads remaining
    Callee->>Callee: Push field value 10 onto operand stack
    Callee->>Callee: Subtract 2
    Callee->>Stock: Write remaining as 8
    Callee-->>Caller: Return without a value
    Caller->>Stock: getfield reads remaining through stock
    Caller->>Caller: Push field value 8 onto operand stack
```
1. `Caller` executes bytecode that asks the `JVM` to load the `stock` reference, then the integer `2`, onto the caller's operand stack. The caller's local variable is not removed or changed.
2. The `JVM` consumes those values for the static call and initializes `reserve`'s parameter slots with them. `reserve` can use its own slots without writing to the caller's slots.
3. `reserve` uses its reference to read `remaining` from `Stock`. The read is a field access, not a call to a getter.
4. The field access produces `10` for `reserve` to compute with. The read does not change `Stock`.
5. `reserve` subtracts `2` from `10`, computing `8`. Up to this point, the field still holds `10`.
6. `reserve` writes `8` to `remaining` on `Stock`. This is the step that changes the object.
7. `reserve` returns without a value. The `JVM` completes that invocation and resumes `Caller` at the next instruction.
8. `Caller` uses its unchanged `stock` reference to read `remaining` from `Stock`. That reference still identifies the object that `reserve` updated.
9. The field read produces `8` for `Caller`. Nothing had to be copied back out of a parameter slot.

The bytecode makes the distinction visible. At this call site, `aload` loads a reference from a local slot, and `iconst_2` pushes the integer `2`. `invokestatic` invokes the static method. In `reserve`, the reference parameter starts in local slot `0` and the `int` parameter starts in slot `1`. There is no implicit receiver parameter in a static method.

Inside `reserve`, `getfield` reads `remaining`, `iload` loads the quantity, `isub` subtracts it, and `putfield` writes the result. To do both field operations, the instruction sequence keeps a copy of the object reference on the operand stack with `dup`. The first field operation consumes one reference to read the old count; the second consumes the other reference and the new count to perform the write. `return` ends the `void` invocation.

Contrast that with `resetLocally`. Its `new` instruction creates an instance, and `invokespecial` invokes the constructor. After construction, `astore` stores the resulting reference in `resetLocally`'s local slot. The constructor initializes the new object's field, but `resetLocally` never uses the new reference to overwrite anything in the caller. By comparison, `reset` uses `areturn` to return a reference value. The caller's own `astore` then performs the assignment to `stock`.

Frames, slots, and the operand stack describe JVM behavior, not a guarantee about where each value sits in physical memory. A just-in-time compiler can translate frequently executed bytecode to machine code while the program runs. It can *inline* a call, integrating the callee's work into the caller's machine code rather than making a separate machine-level call. The optimized code must still preserve the observable behavior: a parameter assignment cannot replace the caller's variable, and a later read of the updated field sees the effect in this example.

### See It Yourself

Save the two examples as `CountReservation.java` and `StockReservation.java` in your current directory. With a Java 25 JDK, compile into a separate output directory and inspect the class files with `javap`, the JDK's disassembler.

```bash
mkdir -p out
javac -d out CountReservation.java StockReservation.java
java -cp out com.example.references.CountReservation
java -cp out com.example.references.StockReservation
# -p includes private helpers; -c shows their instructions.
javap -classpath out -p -c com.example.references.StockReservation
```

Find `invokestatic` for the call to `reserve` in `main`, then find `putfield` in `reserve` and `astore` in `resetLocally`. The numeric suffix on an instruction such as `astore_0` identifies its slot; read it in the context of the method that contains it. Finally, compare `areturn` in `reset` with the store immediately after the call to it in `main`. Those instructions belong to different methods, and only the store in `main` changes `main`'s `stock` variable.

**Key points**
- A JVM invocation has its own local slots; argument values initialize the parameter slots.
- `putfield` writes to an object; `astore` writes a reference into a local slot.
- JVM optimizations can change the execution strategy without changing what Java code observes.

## Where This Breaks in Production

The same confusion becomes harder to spot when an object leaves the method that creates it. Imagine a checkout service that stores pending product codes and hands them to a reporting component. The reporter wants to sort or filter its copy. If the service returns its internal list, the reporter has another reference to the same list, not a copy. A single thread is enough to lose data: clearing the “report copy” clears the service's list.

A *defensive copy* is a copy made at a boundary so changes on one side cannot change the state on the other. The service has two boundaries. A constructor can accept a list the caller still holds, and a method can return a list the service still holds. Copying at only one boundary leaves the other route open.

```mermaid
flowchart TD
    A["Caller list enters checkout"] -->|"Keep the reference"| B["Unsafe queue shares caller list"]
    B -->|"Return the same list"| C["Reporter can clear queue state"]
    A -->|"Copy into a new list"| D["Safe queue owns its list"]
    D -->|"Take a snapshot"| E["Reporter receives an unmodifiable list"]
    E -->|"Create a working copy if needed"| F["Reporter edits only its working list"]
```
1. `Caller list enters checkout` as an argument. The constructor receives a copy of the reference; the list itself is still shared at that point.
2. `Unsafe queue shares caller list` because it keeps the supplied reference. Later edits through the caller's reference reach the queue's state.
3. The unsafe queue also returns the same list. `Reporter can clear queue state` because its reference identifies the internal list.
4. On the safer path, the constructor copies the list into a new list. `Safe queue owns its list`, so later edits to the caller's list structure do not affect it.
5. The safe queue takes a snapshot, a list representing its contents at the time of the call. `Reporter receives an unmodifiable list` and cannot add, remove, or replace entries through it.
6. If the reporter needs to edit, it copies the snapshot into its own mutable list. `Reporter edits only its working list`, leaving the queue and the snapshot unchanged.

The following example uses product codes as strings. A string is immutable: its text cannot be changed after creation. That matters because both copies here are *shallow*: they copy the list structure but keep the same element references. That is enough for strings. For mutable elements, changing an element would still affect any list holding that same element.

```java
package com.example.references;

import java.util.ArrayList;
import java.util.List;

public final class CheckoutQueueExample {
    private static final class ExposedQueue {
        private final List<String> pending;

        private ExposedQueue(List<String> pending) {
            this.pending = pending; // Keeps an alias to the caller's list.
        }

        private List<String> pendingCodes() {
            return pending; // Exposes the internal list.
        }
    }

    private static final class SnapshotQueue {
        private final List<String> pending;

        private SnapshotQueue(List<String> pending) {
            this.pending = new ArrayList<>(pending); // Copies on entry.
        }

        private void enqueue(String code) {
            pending.add(code);
        }

        private List<String> pendingCodes() {
            return List.copyOf(pending); // Returns a stable list of codes.
        }
    }

    public static void main(String[] args) {
        var incoming = new ArrayList<>(List.of("SKU-42"));
        var exposed = new ExposedQueue(incoming);
        var safe = new SnapshotQueue(incoming);

        exposed.pendingCodes().clear();
        System.out.println(incoming);
        System.out.println(safe.pendingCodes());

        List<String> snapshot = safe.pendingCodes();
        safe.enqueue("SKU-99");

        var reportRows = new ArrayList<>(snapshot);
        reportRows.clear();
        System.out.println(snapshot);
        System.out.println(safe.pendingCodes());
    }
}
```

The output is `[]`, `[SKU-42]`, `[SKU-42]`, and `[SKU-42, SKU-99]`. The first line shows that clearing the exposed list also cleared `incoming`. The second shows why copying at construction mattered. The final two lines show that enqueueing a new code does not change a previously returned snapshot. Editing `reportRows` does not change either list. Calling `snapshot.clear()` instead would throw `UnsupportedOperationException`. `List.copyOf` also rejects `null` elements; if a real queue does not accept `null` codes, reject them on entry so a bad value does not fail later when a reader asks for a snapshot.

An unmodifiable *view*, such as the result of `Collections.unmodifiableList(pending)`, is not a snapshot. It blocks writes through the returned view but still reflects later changes to `pending`. Use a view only when readers are supposed to see those changes and the underlying list is managed accordingly. For mutable elements, decide what a reader should receive: often a small immutable representation of each element is clearer and cheaper than trying to duplicate everything reachable from the list.

Copying has a cost. In this queue, a snapshot of an `ArrayList` with 10,000 codes has to process 10,000 entries even if the report reads only the first ten. It allocates storage for the references, not 10,000 new strings. When many requests take snapshots, the repeated traversal and allocations can add latency and increase the work of the garbage collector, the JVM component that reclaims unused memory. If readers need only a count or a page, expose that result instead of handing them a copy of the full queue. For state confined to one short operation with no aliases escaping it, copying on every helper call solves no boundary problem.

The example is single-threaded. If several request threads use the same queue, copying the list does not coordinate concurrent access. A copy taken while another thread modifies an `ArrayList` is not guaranteed to be a consistent snapshot. Likewise, `stock.remaining -= quantity` is a read, a calculation, and a write; two threads can both read ten and both write eight, losing one reservation. A JVM-local shared queue needs a design that coordinates reads and writes, for example using the same lock around each update and snapshot. A lock lets only one thread at a time execute the code it protects. For inventory shared across service instances, a lock in one JVM is not enough; the reservation rule needs to be enforced where the shared inventory is stored.

**Key points**
- Copy at the boundary where an alias would let another component change state it does not own.
- A shallow snapshot isolates list structure, not mutable elements.
- Copying is neither free nor a substitute for coordinating shared writes.

## What Pass-by-Value Is NOT

A common mistake is to classify the passing mechanism by the result you observe: a local change means “value,” while a visible object change means “reference.” Instead, classify the operation that produced the result. Ask what receives the assignment or write.

```mermaid
flowchart TD
    A["Helper uses a reference parameter"] -->|"Assign to the parameter"| B["Only the callee variable changes"]
    A -->|"Write a field or array element"| C["The referenced object changes"]
    A -->|"Declare the parameter final"| D["Parameter reassignment is forbidden"]
```
1. Start with `Helper uses a reference parameter`. The reference value has already been copied into the callee's parameter; each branch describes what the helper does with that variable.
2. `Assign to the parameter` replaces the reference in the callee. `Only the callee variable changes`; the caller has its own variable.
3. `Write a field or array element` goes through the reference to storage on the object. `The referenced object changes`, so another alias can read the updated state.
4. `Declare the parameter final` means `Parameter reassignment is forbidden`. This restricts assignment to that variable; it says nothing about whether the referenced object can be changed.

### Not Pass-by-Reference

*Pass-by-reference* would give a method access to the caller's variable itself, so assigning to a parameter could assign to that caller variable. Java does not do that. In `resetLocally`, a reference value is passed, but it is passed **by value**. By the same rule, a method that swaps two parameter values swaps only its own copies. To swap values in caller-owned storage, return the swapped values for the caller to assign, or explicitly update two locations in a mutable object that the caller shares with the method.

### Not an Automatic Object Copy

Java does not duplicate the fields of an object when you pass its reference. An array is also an object, with indexed elements. Assigning to a parameter named `quantities` is local; assigning to `quantities[0]` writes to an element on that particular array. When the method only needs to change one element, passing the array does not impose a full-array copy. If the caller must keep its array unchanged, make that copy explicitly.

### Not Immutability from `final`

*Immutability* means an object's state cannot change after creation. On an initialized parameter, `final` means the variable cannot be reassigned. It does not make the object immutable. The methods here show the difference in one place: the first reassigns its parameter without redirecting the caller’s variable, the second edits the array through a `final` parameter, and the third returns an updated array without editing the input.

```java
package com.example.references;

public final class PickQuantities {
    public static void main(String[] args) {
        int[] quantities = {2, 5};

        replaceLocally(quantities);
        System.out.println(quantities[0]);

        clearFirst(quantities);
        int[] revised = withFirst(quantities, 4);
        System.out.println(quantities[0]);
        System.out.println(revised[0]);
    }

    private static void replaceLocally(int[] quantities) {
        quantities = new int[] {0, 5}; // Does not replace the caller's array.
    }

    private static void clearFirst(final int[] quantities) {
        quantities[0] = 0; // final forbids rebinding, not element writes.
    }

    private static int[] withFirst(int[] quantities, int quantity) {
        int[] revised = quantities.clone(); // Copies this primitive array.
        revised[0] = quantity;
        return revised;
    }
}
```

The first line is `2`: the local replacement did not change the caller's array. The next lines are `0` and `4`: `clearFirst` changed the original, and `withFirst` changed only its copy. Cloning this `int[]` copies the primitive element values. Cloning an array of references instead copies those references, so it does not isolate changes to the objects stored in the array.

**Key points**
- Passing a reference value is not the same as passing a variable by reference.
- Array elements and object fields can be shared without sharing parameter variables.
- `final` restricts assignment to a variable, not mutation of the object it identifies.

## Putting It All Together

When you design a method, start with what callers should observe after it returns. Should they obtain a new value, should all holders see a change on the same object, or should they receive an independent result? The answer guides the signature, not just the implementation. A `void` method that intentionally changes shared state is different from a method that returns a result and leaves the input alone.

```mermaid
flowchart TD
    A["Choose what the caller should observe"] -->|"A new value"| B["Return a result"]
    B -->|"Caller chooses to replace its value"| C["Assign the result at the call site"]
    A -->|"A change to the same object"| D["Write to the object explicitly"]
    A -->|"A result that must not share mutable state with the input"| E["Return an independent result"]
```
1. `Choose what the caller should observe` before deciding whether the implementation should write a field, return a value, or do both.
2. For `A new value`, `Return a result` rather than assigning to a parameter. This applies to both a primitive count and a replacement reference.
3. If the caller wants to replace its stored value, `Assign the result at the call site`. The method cannot do that assignment on the caller's behalf.
4. For `A change to the same object`, `Write to the object explicitly`. The method's name and contract should tell callers that aliases can observe the update.
5. For `A result that must not share mutable state with the input`, `Return an independent result`. Use an immutable value or copy the state that must be independent; returning another reference to the input does not give the caller a separate mutable result.

For the checkout calculation, an immutable result makes the choice simple. A *record* is a Java class declared with named components; Java supplies a constructor and a method for reading each component. Here the only component is a primitive count, so there is no mutable object inside the record to share. The `reserve` method returns a new balance and explicitly rejects a quantity outside the available range.

```java
package com.example.references;

public final class CheckoutBalanceExample {
    private record StockBalance(int remaining) {
        private StockBalance reserve(int quantity) {
            if (quantity <= 0 || quantity > remaining) {
                throw new IllegalArgumentException(
                        "Quantity must be positive and within available stock");
            }
            return new StockBalance(remaining - quantity);
        }
    }

    public static void main(String[] args) {
        StockBalance balance = new StockBalance(10);
        StockBalance before = balance;

        balance = balance.reserve(2); // Store the result in the caller.
        System.out.println(before.remaining());
        System.out.println(balance.remaining());
    }
}
```

This prints `10` and `8`. The reference stored in `before` still identifies the original balance. The expression on the right of the assignment runs first; only when it returns successfully does the caller replace `balance`. If `reserve` rejects the quantity and throws, the assignment does not happen. Returning a new balance is a good fit for a local calculation or a before-and-after comparison. It does not, by itself, reserve inventory across requests.

When reviewing code, follow the writes. First, identify the argument value. Next, mark each assignment as a write to a local variable, a field, or an array element. Finally, look at the call site and check whether the return value is used. That short trace gives the right answer whether the methods pass integers, objects, or arrays.

**Key points**
- Use return values for replacements and explicit object writes for intentional changes to shared state.
- Check what each assignment targets and whether the caller stores the result.
- Java passes every argument by value; what varies is what the copied value lets the method reach.
