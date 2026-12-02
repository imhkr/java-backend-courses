# Arrays and Methods

A checkout service receives the prices of three order lines in cents: `1299`, `250`, and `499`. The first version adds `1299 + 250 + 499` and gets `2048`. Then a test sends an order with one line, and another sends an order with no lines. The addition was right; the assumption that every order has three lines was wrong.

The prices belong together. They have the same type, their order matches the order lines, and the service knows how many it has when it starts calculating. Put them in an array and the same loop can visit one price, three prices, or none.

The calculation belongs in one place, too. The checkout service and its tests should call the same named operation instead of keeping separate copies of the loop. That operation needs to say what it accepts and what it returns: give it the prices, and get back a total in cents.

There’s one decision the loop won’t make for you: can the operation change the prices it receives? Reading the array leaves the caller’s data alone. Writing to it changes what the caller sees. Those two operations can look almost identical at the call site, so their names and contracts need to tell them apart.

**An array is a fixed-length object that holds values of one declared component type in numbered positions, and a method is a named operation that can take inputs, perform work, and return a result.**

## From Three Prices to Any Number

In `int[] prices = {1299, 250, 499};`, `int[]` is the type of the variable, `prices` is its name, and the values in braces supply the array’s initial contents. The component type is `int`: each position holds one integer. The variable holds a *reference*, a value that lets Java find the array object. The prices themselves live in that object, not in the variable.

An *index* is a position number. Java starts at zero, so an array of length three has indexes `0`, `1`, and `2`. The expression `prices.length` gives the number of positions, not the last index. It’s a field, so you write `.length`, not `.length()`.

```mermaid
flowchart LR
    Ref["prices"] --> Arr["Array of length 3"]
    Arr --> First["Index 0 holds 1299"]
    Arr --> Second["Index 1 holds 250"]
    Arr --> Third["Index 2 holds 499"]
```
1. `prices` holds a reference to the `Array of length 3`. The variable and the array are separate: the variable can later refer to another array.
2. `Index 0 holds 1299`. Read the first price with `prices[0]`.
3. `Index 1 holds 250`. Read the second price with `prices[1]`.
4. `Index 2 holds 499`. This is the final position because the last valid index is `length - 1` for a nonempty array.

Use a *method declaration* to define an operation and a *method call* to run it. In the declaration below, `totalCents` is the name, `int[] linePricesCents` is a *parameter* that receives an input, and `long` is the return type. In the call `totalCents(prices)`, `prices` is the *argument*: the expression whose value is passed to the method. The `static` keyword lets you call this operation without first creating an `OrderTotals` object; the calculation needs only the supplied prices.

```java
package com.example.checkout;

public class OrderTotals {
    public static void main(String[] args) {
        int[] prices = {1299, 250, 499};
        int[] emptyOrder = new int[0];
        int[] pricesToFill = new int[3];

        System.out.println(totalCents(prices));        // 2048
        System.out.println(totalCents(emptyOrder));    // 0
        System.out.println(totalCents(pricesToFill));  // 0
    }

    public static long totalCents(int[] linePricesCents) {
        long total = 0;
        for (int price : linePricesCents) {
            total += price; // Accumulate in long, even though each price is int.
        }
        return total;
    }
}
```

The `for (int price : linePricesCents)` form is an *enhanced for loop*. Each iteration reads the next component into the local variable `price`. Use it when you need the values in order but don’t need their indexes. The loop runs zero times for `emptyOrder`, so the method returns its starting total of `0`. That’s a deliberate contract: the sum of no prices is zero.

`new int[3]` creates three positions and gives each the default `int` value, `0`. It does not create an empty array with room reserved for later. `totalCents` reads all three positions in `pricesToFill`, and it cannot tell an unfilled slot from a real zero-cent line. For an array of references, such as `String[]`, each position starts at `null`, which means it refers to no object.

The accumulator is `long` because many valid `int` prices can add up to more than an `int` can hold. Declaring only the return type `long` would not be enough if the additions still happened in an `int` variable. By the time `return` widened that variable to `long`, the arithmetic could already have produced the wrong value.

**Key points**
- An array’s length is fixed at creation, and its valid indexes run from zero up to but not including `length`.
- A method declares its parameters and return type; a caller supplies arguments.
- Use enhanced `for` to read every value when the position does not matter.
- Choose the accumulator type for the largest possible total, not just the largest input.

## Make the Method Contract Visible

A method’s *contract* tells callers what inputs are valid, what result to expect, and what the method may change. Java’s types tell you that `int[]` holds integer values. They don’t tell you whether `null` is allowed, whether negative values represent credits, or whether the method edits the array. State those decisions in the method’s name, validation, and tests.

Suppose support needs a preview in which the first line costs `999` cents. The original prices must remain available for the actual checkout. A call that promises a preview should return a changed copy. A call that intentionally changes the supplied array should say so in its name. The examples below accept arrays with at least one line and require a nonnegative replacement price.

```mermaid
flowchart TD
    Call["Caller has prices"] --> Edit["replaceFirstPriceInPlace"]
    Call --> Copy["copyWithFirstPrice"]
    Edit -->|After validation succeeds| Original["Write to the original array"]
    Copy -->|After validation succeeds| New["Clone the array"]
    New --> Changed["Write to the clone"]
    Changed --> Result["Return the clone"]
```
1. `Caller has prices` and can pass its array to either method. In both calls, Java copies the reference value into the method parameter, not the array data.
2. Both methods call `requireFirstLine` before writing or cloning. If validation fails, the method throws. If it succeeds, `replaceFirstPriceInPlace` uses the copied reference to `Write to the original array`. The caller sees the new first price because both references identify the same array.
3. After validation succeeds, `copyWithFirstPrice` uses `Clone the array` to create a second `int[]` with the same length and values.
4. `Write to the clone` changes position zero in that second array only. The original first price stays as it was.
5. `Return the clone` gives the caller a reference to the preview array so it can use the result without changing the original order.

```java
package com.example.checkout;

import java.util.Objects;

public class PricePreviews {
    public static void main(String[] args) {
        int[] prices = {1299, 250, 499};

        int[] preview = copyWithFirstPrice(prices, 999);
        System.out.println(OrderTotals.totalCents(preview)); // 1748
        System.out.println(OrderTotals.totalCents(prices));  // 2048

        replaceFirstPriceInPlace(prices, 999);
        System.out.println(OrderTotals.totalCents(prices));  // 1748
    }

    public static void replaceFirstPriceInPlace(int[] prices, int replacement) {
        requireFirstLine(prices, replacement);
        prices[0] = replacement; // Mutates the caller's array.
    }

    public static int[] copyWithFirstPrice(int[] prices, int replacement) {
        requireFirstLine(prices, replacement);
        int[] copy = prices.clone(); // A separate array for the preview.
        copy[0] = replacement;
        return copy;
    }

    private static void requireFirstLine(int[] prices, int replacement) {
        Objects.requireNonNull(prices, "prices");
        if (prices.length == 0) {
            throw new IllegalArgumentException("Order has no first line");
        }
        if (replacement < 0) {
            throw new IllegalArgumentException("Replacement price must be nonnegative");
        }
    }
}
```

A `void` method returns no value. It can still have a visible effect: `replaceFirstPriceInPlace` writes into the original array. Calling it merely to calculate a preview would be wrong because subsequent calls would read the changed price. By contrast, `copyWithFirstPrice` returns an `int[]`; use that result for the preview rather than discarding it.

The helper is `private`: code within the enclosing top-level class body, including any nested classes, can call it directly. It gives both public methods the same input rules. `Objects.requireNonNull` throws `NullPointerException` with the supplied message for a missing array. The empty-array and negative-replacement checks throw `IllegalArgumentException` because the supplied values don’t meet the contract. The checks happen before any write, so an invalid replacement leaves the array untouched.

An *alias* is another reference to the same object. `int[] preview = prices;` creates an alias, not a preview copy. In contrast, `prices.clone()` creates a second array. With `int[]`, the second array has independent integer values. With an array of references, cloning copies the references into a new array, not the objects they identify. Changing a position in the clone then leaves the original position alone, but changing a shared object can still be visible through both arrays.

**Key points**
- Name a method so callers can tell whether it reads, mutates, or returns a copy.
- Assigning an array reference to a second variable does not copy the array.
- `clone()` copies an array’s positions; it does not clone objects referenced by those positions.
- Validate before writing when invalid input must leave caller data unchanged.

## Under the Hood

The *Java compiler*, `javac`, translates source into *bytecode*: instructions stored in a class file and understood by the Java Virtual Machine, or JVM. The compiler calculates neither the order total nor the array contents. It emits instructions to create and fill the array when `main` runs, and instructions to read and add its elements when `totalCents` runs.

Before the JVM invokes `OrderTotals.main`, it loads and initializes `OrderTotals`. The `prices` array is local to `main`, so class initialization doesn’t create it. Execution reaches `int[] prices = {1299, 250, 499};` on the thread running `main`. The bytecode for that line creates an `int` array of length three and writes each supplied price into its position. The `prices` local variable now holds the reference.

```mermaid
sequenceDiagram
    participant Main as main
    participant Array as int array
    participant Sum as totalCents
    Main->>Array: Allocate three slots
    Main->>Array: Store three prices
    Main->>Sum: Call with reference value
    Sum->>Array: Read length
    loop Each valid index
        Sum->>Array: Read price at index
        Array-->>Sum: Price value
    end
    Sum-->>Main: Return long total
```
1. `main` asks for `Allocate three slots` in the `int array`. A new array has a fixed length and default-initialized positions.
2. `main` carries out `Store three prices`, writing `1299`, `250`, and `499` into positions `0`, `1`, and `2`.
3. `main` makes `Call with reference value` to `totalCents`. The method receives its own parameter containing a copy of the reference to the same `int array`. This does not start a new thread.
4. `totalCents` performs `Read length` on the `int array`. That length gives the loop its stopping point.
5. For `Each valid index`, `totalCents` requests `Read price at index`. The `int array` supplies the `Price value`, and `totalCents` adds it to the running total before advancing. The diagram shows reads and writes, not calls to methods on the array.
6. `totalCents` finishes with `Return long total`. `main` receives `2048` and passes it to `System.out.println`.

A method invocation has a *frame*, the JVM’s model for the state of that invocation. A frame includes local variables and an *operand stack*, a temporary work area for bytecode operands and results. The thread running `main` makes the static call using the `invokestatic` instruction. In the JVM model, the call takes the reference from the caller’s operand stack and supplies it as the callee’s parameter. The caller’s frame remains available so execution can resume after the call.

The enhanced loop over an array uses an index in the bytecode, even though the source doesn’t declare one. For this example, `javac` emits `arraylength` to read the length, a comparison to stop at the length, and `iaload` to fetch an `int` component. `iaload` requires a non-null array reference and an index in range. A null reference causes `NullPointerException`; an invalid index causes `ArrayIndexOutOfBoundsException`. An invalid access throws an exception instead of reading unrelated data. A handler can catch the exception and continue execution. An enhanced loop over an array does not need an *iterator*, a separate object that supplies values one at a time.

For each price, `i2l` converts the `int` to a `long`, and `ladd` adds it to the accumulator. After the final iteration, `lreturn` returns the `long` to the caller. At this point the method returns a number, not a reference to the accumulator. The accumulator belongs to that invocation; a second call starts it at zero again.

Array objects are allocated on the JVM’s *heap*, the memory area for objects and arrays in the JVM model. A local reference and the object it identifies are different things: returning from a method discards that invocation’s frame, but an array can remain usable through references elsewhere. If a method returns a newly allocated array, the caller can keep using it after the callee returns.

Bytecode explains the program’s behavior, not necessarily every operation the processor executes. A *just-in-time compiler*, or JIT compiler, can translate frequently executed bytecode into machine code. It may insert the body of a small method into its caller instead of making a separate machine-level call, or remove a repeated bounds check when it can prove the access stays within bounds. It must still preserve observable behavior. Don’t reason about whether a null or out-of-range access is legal based on whether a particular machine instruction appears.

### See It Yourself

Save the first example as `src/com/example/checkout/OrderTotals.java`. From the directory containing `src`, compile it, inspect the class file with the JDK’s `javap` disassembler, and run it:

```bash
mkdir -p out
javac -g -d out src/com/example/checkout/OrderTotals.java
javap -classpath out -c com.example.checkout.OrderTotals
java -cp out com.example.checkout.OrderTotals
```

In `main`, find `newarray` and `iastore`: they allocate an `int[]` and write components into it. Find the `invokestatic` entry for `totalCents` and compare it with the source call. In `totalCents`, look for `arraylength`, `iaload`, `i2l`, `ladd`, and `lreturn`. The exact instruction offsets don’t matter; follow where values enter, where the branch skips an empty loop, and where the result comes out.

You can also put a debugger breakpoint on `total += price;`. On the first hit, inspect `price`, `total`, and `linePricesCents.length`. Step over the addition and watch `total` change from `0` to `1299`. The two calls with arrays of length three reach the breakpoint; the call with the empty array does not.

**Key points**
- The local array is allocated when `main` executes its creation line, not when the class is initialized.
- A static method call passes values on the current thread; passing an array copies only its reference.
- Array loads and stores must respect null and bounds rules, even when the JVM optimizes the code.
- Use `javap -c` to connect the source loop to the instructions that read, add, and return.

## Pitfalls That Reach Production

Use an *indexed loop* when you need to write a position or use the position itself as part of the calculation. The ordinary full-array condition is `index < prices.length`. If you use `<=`, the loop tries one position too many. An empty array makes the error especially easy to see: `0 <= 0` is true, but position zero doesn’t exist.

There is a different mistake in the enhanced loop. Assigning to its local `price` variable doesn’t write back to the array. That happens even though the method has a reference to the original array: it never uses the reference to perform a store. The following methods cap prices for illustration and expect a non-null array and a nonnegative cap.

```java
package com.example.checkout;

import java.util.Arrays;

public class PriceCaps {
    public static void main(String[] args) {
        int[] prices = {1299, 250, 499};

        capLoopVariable(prices, 1000);
        System.out.println(Arrays.toString(prices)); // [1299, 250, 499]

        capInPlace(prices, 1000);
        System.out.println(Arrays.toString(prices)); // [1000, 250, 499]
    }

    public static void capLoopVariable(int[] prices, int maximum) {
        for (int price : prices) {
            price = Math.min(price, maximum); // Wrong: reassigns a local value.
        }
    }

    public static void capWithWrongBound(int[] prices, int maximum) {
        for (int index = 0; index <= prices.length; index++) { // Wrong: includes length.
            prices[index] = Math.min(prices[index], maximum);
        }
    }

    public static void capInPlace(int[] prices, int maximum) {
        for (int index = 0; index < prices.length; index++) {
            prices[index] = Math.min(prices[index], maximum); // Writes to the array.
        }
    }
}
```

`capWithWrongBound` can do more than throw an exception. For the three-price example, it can cap the first price and finish processing indexes `1` and `2` before it fails at `3`. Earlier writes are not undone when the method throws. If the caller catches the exception and continues with the original array, it now has modified data despite the failed call.

```mermaid
flowchart TD
    Start["Need capped prices"] --> Question{"May this method change the input"}
    Question -->|Yes| InPlace["Run capInPlace on the input"]
    Question -->|No| Copy["Clone the input"]
    Copy --> OnCopy["Run capInPlace on the clone"]
    OnCopy --> Use["Use the clone downstream"]
```
1. `Need capped prices` is the calculation. Before picking a loop, answer `May this method change the input`: who else will read those prices, and do they need the original values?
2. `Yes` leads to `Run capInPlace on the input`. Each assignment updates a position in the original array. Use this route when the caller expects that change and can control who reads the array while it is being edited.
3. `No` leads to `Clone the input`. The clone starts with the original values but has independent positions.
4. `Run capInPlace on the clone` applies the same loop without writing to the original array.
5. `Use the clone downstream` passes the capped values to the calculation that needs them. A caller that still holds the original reference can continue using the original prices.

Reading or writing every element takes work proportional to the number of positions. Capping in place needs only a few extra variables. Cloning and then capping also needs a second array as large as the first. For three prices that’s a small, easy-to-reason-about cost. With large arrays and many overlapping requests, extra copies increase memory use and the work Java does to reclaim short-lived objects. Copy when a caller needs an independent result, not just because the input happens to be an array.

If you only need a capped **total**, don’t update or copy prices at all. Calculate the capped value during the sum. The version below also shows why a `long` return type alone doesn’t protect an `int` accumulator.

```java
package com.example.checkout;

public class CappedTotals {
    public static void main(String[] args) {
        int[] prices = {1_500_000_000, 1_500_000_000};
        int maximum = 1_500_000_000;

        System.out.println(totalWithIntAccumulator(prices, maximum)); // -1294967296
        System.out.println(totalWithLongAccumulator(prices, maximum)); // 3000000000
    }

    public static long totalWithIntAccumulator(int[] prices, int maximum) {
        int total = 0;
        for (int price : prices) {
            total += Math.min(price, maximum); // Wrong: the addition overflows int.
        }
        return total;
    }

    public static long totalWithLongAccumulator(int[] prices, int maximum) {
        long total = 0;
        for (int price : prices) {
            total += Math.min(price, maximum); // Widen before adding.
        }
        return total;
    }
}
```

*Overflow* occurs when a result falls outside the range of its numeric type. Ordinary Java `int` addition wraps instead of throwing when that happens. Here the expected `3_000_000_000` exceeds the positive `int` limit. Returning the already-wrapped negative value as a `long` preserves the wrong number. Test near the limit if inputs make it reachable; three ordinary checkout prices won’t catch this bug.

At a service boundary, set a maximum number of lines that reflects what the application supports. Reject an excessive count before allocating an array when the count is known. If items arrive one at a time, enforce the limit while reading them. A check inside `totalCents` is too late to prevent memory use if the caller has already allocated and filled the array.

Finally, don’t share an array that one thread is actively changing with another thread that expects a consistent total. A thread is an independent path of execution, and a whole array traversal is not one indivisible operation. A reader can see a mix of original and changed prices. Cloning while another thread writes is also not a guaranteed snapshot. The simple rule for this service is to build and use the order array within one request, without handing it to concurrent writers.

**Key points**
- Use `index < array.length`; a failed loop can leave earlier writes in place.
- Assigning to an enhanced-loop variable does not replace the array component.
- If you only need a derived total, compute it without mutating or copying the input.
- Bound input sizes before allocation and keep mutable arrays away from concurrent writers.

## What Arrays and Methods Are NOT

```mermaid
flowchart LR
    Choice["Choose the contract"] --> Size["Fixed length versus changing size"]
    Choice --> Identity["Empty array versus no array"]
    Choice --> Ownership["Final reference versus fixed values"]
```
1. `Choose the contract` means deciding what the caller can depend on before you choose the representation or write the method.
2. `Fixed length versus changing size` asks whether the number of values is known at creation and remains fixed for that object.
3. `Empty array versus no array` asks whether zero values are valid or whether a required argument is missing.
4. `Final reference versus fixed values` asks whether the variable can point elsewhere and, separately, whether someone can write through it.

### An Array Is Not a Growable List

The length of a particular array never changes. You can allocate a bigger one, copy the contents, and reassign a variable to the new array. Any other reference to the original still identifies the shorter array. If your code keeps discovering lines and needs to append or remove them, a growable list such as `ArrayList` is usually a better fit. It manages changes in size for you. Keep the array when the size is known and the direct representation, such as `int[]`, matches the operation.

### An Empty Array Is Not a Missing Array

`new int[0]` is a real array with a length of zero. `null` is not an array, and attempting to read its length fails. `totalCents` accepts an empty array because zero is the sum of no prices; it does not treat a missing array as an order with zero lines. Collapsing both cases to zero would hide a caller bug if the missing array meant the service never obtained the order data.

### A Final Reference Is Not a Frozen Array

`final int[] prices` prevents reassignment of `prices` after initialization; it does not prevent `prices[0] = 999`. Likewise, a method that returns an existing array reference can give callers a way to modify that array even when the field storing it is `private`. The access restriction applies to the field name, not to an object you give away. If callers need only a count or a sum, return that value rather than exposing the array.

```java
package com.example.checkout;

public class ArrayDistinctions {
    public static void main(String[] args) {
        final int[] prices = {1299};
        int[] emptyOrder = new int[0];
        int[] missingOrder = null;

        prices[0] = 999; // final fixes the reference, not the component.
        System.out.println(prices[0]); // 999
        System.out.println(emptyOrder.length); // 0
        System.out.println(missingOrder == null); // true
    }
}
```

**Key points**
- Replacing an array reference is not resizing the array it used to identify.
- An empty array is valid data; `null` is the absence of a reference to data.
- `final` prevents reassignment, not component writes.

## Putting It All Together

The checkout calculation now has a clear boundary. It accepts a non-null array of nonnegative line prices, with an empty array meaning no billable lines. It returns one `long` total and leaves the prices unchanged. Support previews use a separate operation. The method that calculates the total doesn’t need to know why a caller chose a preview array or the original.

```mermaid
flowchart TD
    Prices["Order prices in cents"] --> Check{"Preview requested"}
    Check -->|No| Original["Use the original prices"]
    Check -->|Yes| Preview["Use copyWithFirstPrice"]
    Original --> Total["Call totalCents"]
    Preview --> Total
    Total --> Result["Receive a long total"]
```
1. `Order prices in cents` supplies the original `int[]`, in order-line order.
2. `Preview requested` separates a real checkout calculation from a hypothetical change to the first line. A preview requires that the first line exist.
3. `No` leads to `Use the original prices`; no copy is needed because summing only reads.
4. `Yes` leads to `Use copyWithFirstPrice`. It checks the replacement and returns a changed array without writing to the original.
5. `Call totalCents` reads whichever array that branch selected. It uses the same loop and the same calculation in either case.
6. `Receive a long total` gives the caller a scalar result: `2048` for the original example or `1748` for the preview at `999` cents.

Check the contract, not just the happy-path number. A small executable check can confirm that an empty order totals zero, a large sum doesn’t wrap, and the preview leaves the original usable. These checks throw `AssertionError` on failure without needing a testing library or a JVM flag.

```java
package com.example.checkout;

public class CheckoutChecks {
    public static void main(String[] args) {
        int[] prices = {1299, 250, 499};
        int[] preview = PricePreviews.copyWithFirstPrice(prices, 999);

        expectTotal("original after preview", 2048, prices);
        expectTotal("preview", 1748, preview);
        expectTotal("empty order", 0, new int[0]);
        expectTotal("one line", 499, new int[] {499});
        expectTotal("sum beyond int range", 3_000_000_000L,
                new int[] {1_500_000_000, 1_500_000_000});
    }

    private static void expectTotal(String scenario, long expected, int[] prices) {
        long actual = OrderTotals.totalCents(prices);
        if (actual != expected) {
            throw new AssertionError(scenario + ": expected " + expected + ", got " + actual);
        }
    }
}
```

Save `PricePreviews` and `CheckoutChecks` as same-named `.java` files alongside `OrderTotals.java`. Compile them into the same output directory and run the checks. A successful run produces no output.

```bash
javac -d out \
  src/com/example/checkout/OrderTotals.java \
  src/com/example/checkout/PricePreviews.java \
  src/com/example/checkout/CheckoutChecks.java
java -cp out com.example.checkout.CheckoutChecks
```

The useful separation is between *which prices* the application chooses and *how* it totals them. The caller makes the first decision; the method owns the second. That separation is why the same short method works for an empty order, a real checkout, and a preview without treating them as three different calculations.

**Key points**
- Use the array to represent the inputs and the method to give the calculation a reusable name.
- Pass the original array to read-only methods; make a copy when the caller needs an independent edited result.
- Check empty and single-element inputs, large sums, and any promise not to mutate the caller’s data.
