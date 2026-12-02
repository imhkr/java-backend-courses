# Variables, Operators and Control Flow

Your team adds a delivery quote to a Java checkout. A cart worth 5,000 cents qualifies for free standard delivery. A lighter cart pays 499 cents, and express delivery adds 799 cents. The rules fit on a sticky note, so the first implementation fits in one long expression.

Then a customer with exactly 5,000 cents in their cart gets charged for standard delivery. The code uses `>` where the rule says “at least,” which needs `>=`. Worse, the expression adds the express fee before checking the threshold, so changing the comparison alone would leave another bug.

You split the calculation into named steps. `subtotalCents` holds the merchandise total, `standardFeeCents` holds the standard delivery charge, and `expressFeeCents` holds the surcharge. Each decision now has a value you can inspect, and neither delivery fee can accidentally qualify the cart for free standard delivery.

On the next review, you walk through three carts: 4,999 cents, 5,000 cents, and 5,001 cents. Then you turn express delivery on for the middle cart. The code reads in the same order as the business rule, and the boundary is visible without doing arithmetic in your head.

**A variable holds a value of a declared type, an operator computes or compares values, and control flow determines which statements run and in what order.**

## Name the Values Before Combining Them

Start with the units. An amount of `5_000` means nothing by itself: it might be dollars, cents, or an order count. Use `subtotalCents` for the merchandise total and `freeDeliveryThresholdCents` for the cutoff. An underscore inside `5_000` helps you read the number; Java treats it as the same value as `5000`.

A *declaration* introduces a name and its type. In `int subtotalCents = 5_000;`, `int` says the value is a signed 32-bit integer, `subtotalCents` is the name, and `= 5_000` supplies the initial value. A *local variable* is declared inside a method or another executable block. Its *scope* is the region of source code where that name is available. A method *parameter* is a named input that receives a value when the caller invokes the method.

An *expression* can produce a value or perform an action without producing a value, as when it calls a `void` method. The expression `subtotalCents >= freeDeliveryThresholdCents` produces a `boolean`, which is either `true` or `false`. A *statement* directs an action, such as declaring a variable, assigning it a value, or returning a result. An `if` statement uses a boolean expression to decide whether to run a block of statements enclosed in braces.

```mermaid
flowchart TD
    A["Merchandise subtotal in cents"] --> B["Compare with 5,000"]
    B -->|"At least 5,000"| C["Standard fee is 0"]
    B -->|"Below 5,000"| D["Standard fee is 499"]
    C --> E["Check express selection"]
    D --> E
    E -->|"Selected"| F["Add 799"]
    E -->|"Not selected"| G["Add 0"]
    F --> H["Delivery fee in cents"]
    G --> H
```
1. **Merchandise subtotal in cents** goes to **Compare with 5,000**. Only merchandise counts toward the threshold.
2. **Compare with 5,000** sends a cart **At least 5,000** to **Standard fee is 0**. The equality case belongs here.
3. **Compare with 5,000** sends a cart **Below 5,000** to **Standard fee is 499**. This is the only other outcome.
4. Both **Standard fee is 0** and **Standard fee is 499** lead to **Check express selection**. The surcharge is a separate decision, whichever standard fee applies.
5. **Check express selection** leads to **Add 799** when **Selected**, or **Add 0** when **Not selected**.
6. **Add 799** and **Add 0** both lead to **Delivery fee in cents**. This result contains delivery charges, not the merchandise subtotal.

Here is the rule as a complete class. Save it as `DeliveryQuote.java`. The `main` method gives you two calls you can run without a web server or a test framework.

```java
package com.example.checkout;

public class DeliveryQuote {
    public static int deliveryFeeCents(int subtotalCents, boolean expressSelected) {
        if (subtotalCents < 0) {
            throw new IllegalArgumentException("subtotalCents must not be negative");
        }

        final int freeDeliveryThresholdCents = 5_000;
        final int standardFeeCents;

        if (subtotalCents >= freeDeliveryThresholdCents) {
            standardFeeCents = 0;
        } else {
            standardFeeCents = 499;
        }

        final int expressFeeCents = expressSelected ? 799 : 0;
        return standardFeeCents + expressFeeCents;
    }

    public static void main(String[] args) {
        System.out.println(deliveryFeeCents(4_999, false));
        System.out.println(deliveryFeeCents(5_000, true));
    }
}
```

The first call prints `499`. The second prints `799`, not `0`: qualifying for free standard delivery does not waive the express surcharge. The first `if` is a *guard clause*, a check that stops the method before its main calculation when an input violates the method's rules. Here `throw` stops normal execution and reports the invalid argument to the caller.

`final` prevents a second assignment to a local variable. It does not require an initializer on the declaration line: `standardFeeCents` is assigned once on whichever branch runs. The compiler can prove the value exists before the `return`. If you remove the `else` branch, the compiler rejects the read; a local `int` does not start at zero for you. This rule is called *definite assignment*: every path that can reach a read must already have assigned the variable.

The conditional operator `condition ? whenTrue : whenFalse` produces one of two values. Java evaluates only the selected expression. It works well for choosing `799` or `0`; the `if` and `else` are equally valid for that decision. Choose the shape you can read aloud without losing track of which rule you are implementing.

**Key points**
- Put the unit in the name when the type cannot express it.
- Write the comparison that matches the rule: “at least” means `>=`.
- The compiler requires local variables to be definitely assigned before you read them.

## Turn Decisions Into Statements

Operators take *operands*, the values or expressions they act on. In `quantity * unitPriceCents`, the two operands are `quantity` and `unitPriceCents`. Arithmetic operators such as `+`, `-`, `*`, `/`, and `%` compute numbers; `%` gives the remainder after integer division. Comparison operators such as `<`, `>=`, `==`, and `!=` produce booleans. `=` assigns a value; `==` tests equality. With booleans, a slip such as `if (expressSelected = true)` compiles: it sets the variable to `true` and then uses the assigned value as the condition. Write `if (expressSelected)` when you want to test it.

*Precedence* determines how Java groups operators without parentheses. Multiplication binds more tightly than addition, so `quantity * unitPriceCents + deliveryFeeCents` multiplies first and adds delivery once. If the business rule is “add a handling fee to each unit,” write `quantity * (unitPriceCents + handlingFeeCents)`. Grouping makes the intended price rule explicit. It is separate from *evaluation order*: Java evaluates a binary operator's left operand before its right operand, if it needs the right operand at all.

For boolean conditions, `!` negates a value, `&&` means both conditions must be true, and `||` means at least one must be true. Both `&&` and `||` *short-circuit*: once the left side determines the result, Java skips the right side. That lets you place a requirement first, then do work that assumes it has passed.

```java
package com.example.checkout;

public class PackSize {
    public static boolean fitsWholeCartonsWrong(int quantity, int unitsPerCarton) {
        return quantity > 0 && quantity % unitsPerCarton == 0 && unitsPerCarton > 0; // Checks too late.
    }

    public static boolean fitsWholeCartons(int quantity, int unitsPerCarton) {
        return quantity > 0 && unitsPerCarton > 0 && quantity % unitsPerCarton == 0; // Checks before dividing.
    }

    public static void main(String[] args) {
        System.out.println(fitsWholeCartons(12, 6));
        System.out.println(fitsWholeCartons(12, 0));
    }
}
```

The corrected method prints `true` and `false`. The wrong method throws `ArithmeticException` for `(12, 0)` because integer remainder by zero is invalid. Short-circuiting helps only if the guard appears before the expression it protects. Use `&&`, not boolean `&`, for that job: `&` evaluates the right operand even when the left operand is false, provided the left operand completes normally.

When you need to repeat an action, choose a loop based on how you know when to stop. A `for` loop puts the initial value, continuation condition, and update in one place. A `while` loop checks a condition before each pass and is useful when progress is made inside the body rather than by a simple counter. Both can run zero times. A `do`/`while` loop checks at the end, so it runs at least once; use it only if that first pass is valid without a check.

Here, warehouse slots are numbered from zero. `slotCount` represents the number of possible slots, not the last slot number. Every fourth slot starting at zero is reserved. `continue` skips the rest of the current pass; in this `for` loop Java still runs the update before checking the condition again. An unlabeled `break` exits the innermost enclosing loop or `switch` statement. A labeled `break` exits the enclosing statement with the matching label. Use it when hitting a condition makes all remaining passes unnecessary, not when you mean to skip one slot.

```mermaid
flowchart TD
    A["Start at slot 0"] --> B{"Slot below slot count?"}
    B -->|"Yes"| C{"Reserved slot?"}
    B -->|"No"| D["Return available count"]
    C -->|"Yes"| E["Advance slot"]
    C -->|"No"| F["Count available slot"]
    F --> E
    E --> B
```
1. **Start at slot 0** initializes the counter, then **Slot below slot count?** checks whether the current slot exists.
2. **Slot below slot count?** goes to **Reserved slot?** on **Yes**, because only existing slots need a reservation check.
3. **Slot below slot count?** goes to **Return available count** on **No**. A slot equal to `slotCount` is outside the range, even when the count is zero.
4. **Reserved slot?** goes straight to **Advance slot** on **Yes**, leaving the available count unchanged.
5. **Reserved slot?** goes to **Count available slot** on **No**, then **Advance slot** moves past the slot that was just counted.
6. **Advance slot** leads back to **Slot below slot count?**. The next pass checks the incremented counter before doing work.

```java
package com.example.checkout;

public class WarehouseSlots {
    public static int countAvailableWrong(int slotCount) {
        int availableCount = 0;
        for (int slotNumber = 0; slotNumber <= slotCount; slotNumber++) { // Includes a slot that does not exist.
            if (slotNumber % 4 != 0) {
                availableCount++;
            }
        }
        return availableCount;
    }

    public static int countAvailable(int slotCount) {
        if (slotCount < 0) {
            throw new IllegalArgumentException("slotCount must not be negative");
        }

        int availableCount = 0;
        for (int slotNumber = 0; slotNumber < slotCount; slotNumber++) { // Stop before slotCount.
            if (slotNumber % 4 == 0) {
                continue;
            }
            availableCount++;
        }
        return availableCount;
    }

    public static void main(String[] args) {
        System.out.println(countAvailableWrong(5));
        System.out.println(countAvailable(5));
    }
}
```

This prints `4`, then `3`. For five slots, the available ones are 1, 2, and 3; slots 0 and 4 are reserved. The wrong loop counts slot 5. Testing only with `slotCount = 4` would miss the bug because the nonexistent slot 4 would also be skipped as reserved.

Use `switch` when one input selects among named cases rather than among ranges. A `switch` *expression* returns a value and must cover every possible selector value that can match normally. The arrow form selects one arm without continuing into the next. Here a `default` arm rejects unrecognised non-null text; a guard rejects `null`, which denotes a missing reference, before the switch. The carrier codes are exact strings, so `"air"` is not `"AIR"`.

```java
package com.example.checkout;

public class CarrierDispatch {
    public static int pickupHour(String serviceCode) {
        if (serviceCode == null) {
            throw new IllegalArgumentException("serviceCode is required");
        }

        return switch (serviceCode) {
            case "GROUND" -> 16;
            case "AIR" -> 12;
            default -> throw new IllegalArgumentException("Unknown service: " + serviceCode);
        };
    }

    public static void main(String[] args) {
        System.out.println(pickupHour("AIR"));
    }
}
```

This prints `12`, the local warehouse pickup hour for air shipments. Use `if` for a comparison like `subtotalCents >= 5_000`, and `switch` for a choice such as `"GROUND"` versus `"AIR"`. Neither saves you from deciding what to do with invalid input.

**Key points**
- A short-circuit guard protects only expressions to its right.
- For zero-based counting, write the range as `0 <= slotNumber < slotCount` in your notes and use `slotNumber < slotCount` as the loop condition.
- Use `if` for predicates and an arrow `switch` expression for named alternatives that produce a value.

## Under the Hood

Follow `DeliveryQuote.deliveryFeeCents(5_000, true)` as called by `main`. There are two distinct stages: `javac` checks and translates the source before you run it, and the Java Virtual Machine (JVM) runs the resulting code. The translation is *bytecode*: instructions stored in a class file, not instructions for a specific processor.

```mermaid
sequenceDiagram
    participant Dev as You
    participant Comp as javac
    participant VM as JVM
    participant Main as main frame
    participant Fee as fee frame
    Dev->>Comp: Compile DeliveryQuote.java
    Comp-->>Dev: Write the class file
    participant Launcher as java launcher
    Dev->>Launcher: Launch com.example.checkout.DeliveryQuote
    Launcher->>VM: Start JVM and select application class
    VM->>Main: Enter main
    Main->>Fee: Call with 5000 and true
    Fee->>Fee: Check guard and threshold
    Fee->>Fee: Select surcharge and add
    Fee-->>Main: Return 799
    Main->>Main: Print 799
```
1. **You** ask **javac** to **Compile DeliveryQuote.java**. The compiler checks names, types, and assignments before generating executable instructions.
2. **javac** responds to **You** with **Write the class file**. The file contains instructions for both methods; it does not contain a precomputed quote for each cart.
3. **You** use the **java launcher** to launch `com.example.checkout.DeliveryQuote`. The launcher starts the **JVM** and selects the application class.
4. The **JVM** invokes `main` and creates its frame. A frame is the JVM's execution state for one method invocation on the current thread.
5. The **main frame** makes a **Call with 5000 and true** to the **fee frame**. The callee gets its own local storage for the two arguments.
6. The **fee frame** runs **Check guard and threshold**. The amount is nonnegative, and 5,000 qualifies for the zero standard fee.
7. The **fee frame** runs **Select surcharge and add**. `true` selects 799; adding it to zero gives 799.
8. The **fee frame** sends **Return 799** to the **main frame**. The callee's invocation is finished and `main` resumes with its result.
9. The **main frame** runs **Print 799** by calling the output method with the returned integer.

**Compilation.** `javac` resolves `subtotalCents` to the parameter declaration and checks that both sides of `>=` can be compared as integers. It checks that the `if` condition is boolean and that both normal paths assign `standardFeeCents`. A path that throws does not have to assign it: that path cannot reach the read. Scope and definite assignment are source-language rules, not checks that wait for a customer to submit a cart.

**Startup.** The `java` launcher starts a JVM and selects `DeliveryQuote` as the application class. The JVM loads the class file, links the class, and initializes it before `main` runs. Linking includes verification, which checks properties of the class file and its instructions, such as whether instructions consume the expected kinds of values. That is separate from the compiler's source checks. The two local fees are not calculated at startup; their assignments belong to a method invocation.

**Call.** In the JVM's execution model, a thread has a stack of method frames. Each frame has an array of *local variable slots* and an *operand stack*, a temporary area where bytecode instructions take inputs and leave results. `main` puts the arguments for `deliveryFeeCents` on its operand stack and calls the static method with `invokestatic`. In the callee's frame, `subtotalCents` and `expressSelected` start in slots 0 and 1. There is no receiver object for this static method, so no `this` argument takes the first slot. At the bytecode level, this boolean parameter is handled with integer instructions and `true` is represented as `1`.

**Branch.** A conditional branch instruction can make execution continue at a different bytecode offset, the position of an instruction within the method. The guard loads the subtotal and tests its sign. If the value is negative, execution reaches the code that constructs and throws `IllegalArgumentException`; otherwise it jumps over that code. The threshold decision loads the subtotal and compares it with `5_000`, which `javac` can put directly into the instructions because the threshold is a compile-time constant. A compiler can use `if_icmplt` to jump to the 499-cent arm when the subtotal is *less than* 5,000. That is the opposite comparison from the source because the jump goes to the `else` arm. For 5,000, it does not take that jump; the zero-fee arm runs, and an unconditional `goto` can skip the other arm.

**Return.** A conditional branch also selects one arm of the surcharge expression. Integer loads put the two fees on the operand stack, `iadd` consumes them and pushes their sum, and `ireturn` returns that value to the caller. `main` uses it as the argument to `PrintStream.println(int)`. The method call did not create a thread. Two callers on different threads can each have their own subtotal and local fees; a local slot in one invocation is not the slot in the other.

A loop uses the same branch mechanism: check the condition and jump out if it fails, or run the body, update the counter, and jump back. `continue` in the `for` loop jumps to the update; `break` jumps past the loop. The class file contains this fixed set of instructions once, not a separate copy for each possible slot.

On a JVM such as HotSpot, repeatedly executed code may be translated into processor instructions by a *just-in-time compiler*, or JIT. It can optimize the calls and keep intermediate values in processor registers rather than allocating a physical location for every source local. The frame and operand stack describe the bytecode execution model; do not infer a physical allocation or a fixed runtime cost from every line of Java.

### See It Yourself

From the directory containing `DeliveryQuote.java`, use the JDK 25 compiler and disassembler. `javap` is the disassembler: it displays the instructions stored in the class file.

```bash
javac -g -d out DeliveryQuote.java
javap -classpath out -c -l com.example.checkout.DeliveryQuote
java -cp out com.example.checkout.DeliveryQuote
```

`-g` asks the compiler to include debugging information, and `-d out` places the class file under `out` in the package's directory tree. In `javap`, `-c` displays bytecode and `-l` displays line and local-variable tables when present. Find `deliveryFeeCents`, look for the integer comparison and its target, and trace the equal-to-5,000 path through `iadd` and `ireturn`. Ignore the exact instruction offsets; they are positions in this particular class file, not source line numbers or Java guarantees. The final command prints `499` and `799` on separate lines.

**Key points**
- `javac` checks source rules and emits bytecode; each invocation supplies runtime inputs.
- Local slots hold invocation state, and the operand stack passes temporary values between instructions.
- An `if` chooses an instruction path; a loop can branch back to earlier instructions.

## Keep Boundaries Safe in Production

A condition can be correct for every value you tested and still fail on values you never allowed for. A public checkout endpoint may receive a quantity supplied by the caller. A quantity that is positive and fits in an `int` is not necessarily valid for your shop. Decide the business limit and check it before multiplying or looping. A cheap check at entry stops invalid work; a check after the loop would let the caller consume the time first.

A separate question is whether an intermediate result fits its type. *Overflow* occurs when the mathematical result falls outside the type's range. Ordinary `int` multiplication does not throw on overflow; it wraps to a result within the `int` range. Assigning the result to a `long`, a signed 64-bit integer, does not repair damage that happened during multiplication. Make at least one operand a `long` before multiplying. Java then promotes the other operand for that operation, meaning it converts it to `long` before doing the arithmetic.

```mermaid
flowchart TD
    A["Requested quantity and unit price"] --> B{"Both within checkout limits?"}
    B -->|"No"| C["Reject invalid quote"]
    B -->|"Yes"| D["Widen quantity to long"]
    D --> E["Multiply as long"]
    E --> F["Return subtotal cents"]
```
1. **Requested quantity and unit price** go to **Both within checkout limits?** so the calculation sees only permitted inputs.
2. A **No** from **Both within checkout limits?** leads to **Reject invalid quote**. The method does not calculate or return a subtotal for that request.
3. A **Yes** from **Both within checkout limits?** leads to **Widen quantity to long**, which preserves the integer value while changing its type.
4. **Widen quantity to long** leads to **Multiply as long**. The multiplication uses the wider type rather than widening a result already computed as `int`.
5. **Multiply as long** leads to **Return subtotal cents**. The return type preserves the subtotal that the multiplication produced.

```java
package com.example.checkout;

public class MerchandiseSubtotal {
    public static long subtotalCentsWrong(int quantity, int unitPriceCents) {
        return quantity * unitPriceCents; // The int multiplication can overflow first.
    }

    public static long subtotalCents(int quantity, int unitPriceCents) {
        if (quantity < 1 || quantity > 100_000) {
            throw new IllegalArgumentException("quantity must be between 1 and 100000");
        }
        if (unitPriceCents < 0 || unitPriceCents > 100_000) {
            throw new IllegalArgumentException("unitPriceCents must be between 0 and 100000");
        }
        return (long) quantity * unitPriceCents; // Widen before multiplying.
    }

    public static void main(String[] args) {
        System.out.println(subtotalCentsWrong(50_000, 50_000));
        System.out.println(subtotalCents(50_000, 50_000));
    }
}
```

The wrong method prints `-1794967296`; the corrected one prints `2500000000`. The stated bounds cap the result at 10,000,000,000 cents, which fits in a `long`. If the operands were already `long` and you could not prove the product fits, `Math.multiplyExact` would let you detect overflow by throwing `ArithmeticException` rather than accepting a wrapped amount. That check would not replace the business limits: a number can fit its type and still be an invalid order.

A bounded loop can still perform too much work. `WarehouseSlots.countAvailable` takes one pass per slot, suitable when you need to inspect a small range but wasteful when the answer comes entirely from the numbering rule. Here you can count the multiples of four without visiting each slot. With `slotCount > 0`, the highest slot is `slotCount - 1`. Divide that value by four to find how many positive multiples of four fit, then add one for slot zero. Integer division discards the fractional part; for these nonnegative inputs that is exactly the rounding the count needs.

```java
package com.example.checkout;

public class ReservedSlotCount {
    public static int countAvailable(int slotCount) {
        if (slotCount < 0) {
            throw new IllegalArgumentException("slotCount must not be negative");
        }
        if (slotCount == 0) {
            return 0;
        }
        int reservedCount = (slotCount - 1) / 4 + 1;
        return slotCount - reservedCount;
    }
}
```

For five slots the formula subtracts two reserved slots and returns three, matching the loop. It does a fixed number of operations regardless of the slot count. Do not use it if reservations become editable per slot; it counts a pattern, not the reservations stored in a warehouse system. In that case, keep the loop or use an existing count from the source of the data. Under load, expensive loops on many requests at once can occupy CPU time that other requests need, even when every individual loop eventually terminates.

**Key points**
- Check business limits before doing work whose cost depends on input.
- Widen operands before the operation, not the result afterward.
- Replace iteration with arithmetic only when the data actually follows the rule you are counting.

## What Control Flow Is NOT

### Not a Way to Compare Text With `==`

An `int` holds a numeric value, so `==` compares two `int` values directly. A `String` variable holds a reference to an object containing text. `==` between two `String` references asks whether they refer to the same object, not whether the objects contain the same characters. Use `equals` for the content check. Here the literal is the receiver of the call, so a missing `serviceCode` produces `false` instead of an exception.

```java
package com.example.checkout;

public class ServiceChecks {
    public static boolean isAirWrong(String serviceCode) {
        return serviceCode == "AIR"; // Compares object identity, not text.
    }

    public static boolean isAir(String serviceCode) {
        return "AIR".equals(serviceCode); // Compares text and accepts null as a non-match.
    }
}
```

### Not Input Validation by Default

An `else` runs when its `if` condition is false. It does not prove any other condition is true. If an `if` tests `"AIR"` and the `else` assumes `"GROUND"`, then `"A1R"` is routed to ground even though no one chose it. The explicit `default` in `CarrierDispatch` rejects that value. Decide deliberately when unmatched input is an error and when there really is a default service.

### Not Parallel Execution

An `if` selects a path, and a loop repeats work on the thread that entered it. If a loop calls a method that waits for a slow carrier, the next iteration does not start until the call returns. A thread is a path of execution that can make progress independently of other threads; a loop does not create one. If sequential calls do not meet your latency needs, treat that as a design problem about external calls and concurrency, not as a reason to replace `while` with `for`.

```mermaid
flowchart TD
    A["Review the branch or loop"] --> B["Check what equality means"]
    A --> C["Decide how to handle unknown input"]
    A --> D["Account for sequential work"]
```
1. **Review the branch or loop** is the starting point: read the code as instructions, not as a promise that its business assumptions hold.
2. **Review the branch or loop** leads to **Check what equality means**. Decide whether you're comparing numbers, object identity, or text content.
3. **Review the branch or loop** leads to **Decide how to handle unknown input**. Accept or reject values intentionally rather than trusting that the other branch means the other known case.
4. **Review the branch or loop** leads to **Account for sequential work**. Include the time each pass spends waiting as well as the time it spends calculating.

**Key points**
- Use `equals` for text content; reference `==` tests identity.
- An `else` means the preceding condition was false, not that another valid input matched. Handle unknown values explicitly.
- Repetition does not imply concurrency.

## Putting It All Together

A checkout that combines merchandise and delivery must agree on units and ranges. `MerchandiseSubtotal` returns `long` because a permitted cart can total more than an `int` can hold. Start the combined quote with that wider subtotal and keep it wide through the comparison and final addition. Do not cast it back to `int` to reuse the first teaching example; a large valid cart could become negative or wrap to a small amount. The delivery fee itself can stay an `int` because its possible values are small.

```mermaid
flowchart TD
    A["Quantity and unit price"] --> B["Validate and multiply"]
    B -->|"Invalid input"| C["Throw and stop"]
    B -->|"Valid input"| D["Compare long subtotal with 5,000"]
    D --> E["Choose standard fee"]
    E --> F["Add express surcharge if selected"]
    F --> G["Return total cents"]
```
1. **Quantity and unit price** go to **Validate and multiply**, which checks both inputs before calculating a merchandise subtotal.
2. **Validate and multiply** sends **Invalid input** to **Throw and stop**. No delivery decision or total follows an invalid order.
3. For **Valid input**, **Validate and multiply** supplies a `long` to **Compare long subtotal with 5,000**, without narrowing the amount.
4. **Compare long subtotal with 5,000** leads to **Choose standard fee**: zero cents at or above the cutoff, otherwise 499 cents.
5. **Choose standard fee** leads to **Add express surcharge if selected**. The quote adds 799 cents for express and zero otherwise.
6. **Add express surcharge if selected** leads to **Return total cents**, which adds the resulting delivery fee to the merchandise subtotal and returns the sum.

```java
package com.example.checkout;

public class CheckoutTotal {
    public static long totalCents(int quantity, int unitPriceCents, boolean expressSelected) {
        long subtotalCents = MerchandiseSubtotal.subtotalCents(quantity, unitPriceCents);
        int standardFeeCents = subtotalCents >= 5_000L ? 0 : 499;
        int expressFeeCents = expressSelected ? 799 : 0;
        return subtotalCents + standardFeeCents + expressFeeCents;
    }

    public static void main(String[] args) {
        System.out.println(totalCents(1, 4_999, false));
        System.out.println(totalCents(1, 5_000, false));
        System.out.println(totalCents(1, 5_001, false));
        System.out.println(totalCents(1, 5_000, true));
        System.out.println(totalCents(50_000, 50_000, false));
    }
}
```

Compile `CheckoutTotal.java` with `MerchandiseSubtotal.java`. The first three calls print `5498`, `5000`, and `5001`: checking immediately below, at, and above the cutoff shows precisely where the standard fee disappears. The fourth prints `5799`, confirming that express still costs extra at the threshold. The last prints `2500000000`, confirming that a valid subtotal larger than `int` survives the whole calculation.

You can take the same approach into any small Java method. Name the input and its units. Write the rule as a comparison whose equality case you can explain. Keep validation ahead of work that assumes valid data. Then walk the exact boundary and one value on either side. The aim is not to use fewer statements; it is to make each statement's effect clear enough that a reviewer can check the rule against the code.

**Key points**
- Keep the type wide enough from the first arithmetic operation through the return value.
- Test just below, exactly at, and just above a boundary, then vary independent flags.
- Choose the form that lets a reader predict which statement runs next and why.
