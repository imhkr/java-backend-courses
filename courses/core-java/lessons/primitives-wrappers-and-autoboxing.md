# Primitives, Wrappers and Autoboxing

The team that owns an order API adds a delivery retry setting. If a customer leaves it out, the service should use three retries. If a customer sends zero, it should never retry. The team stores the setting in an `int`, Java’s type for a whole number of a fixed size. But an `int` field starts at zero if nothing sets it, so the service can no longer tell those two requests apart.

The team switches the field to `Integer`, an object type that can hold an `int` value. A variable of that type holds a reference to an object or `null`, which means it refers to no object. Now the service can tell “use the default” from “do not retry.”

Then a request with no retry setting crashes. The service tries to compare the `Integer` with the number zero. Java goes looking for the number inside the object, but there is no object to ask. The result is a `NullPointerException`: the operation needed an object and got `null`.

The fix is to keep the `Integer` where absence matters, then turn it into an `int` once the service has chosen and validated a value. Everything that counts down the remaining retries can use the `int` without having to answer the missing-value question again.

**A primitive is a value of a built-in, non-reference type, a wrapper is an object that represents such a value, and autoboxing is Java’s implicit conversion from a primitive to its wrapper, with unboxing as the reverse.**

## Choose the Type for the Job

Start with the question your variable answers. “How many retries remain?” needs a number. “Did the customer specify a number of retries?” needs to represent absence as well. The `int` and `Integer` names look similar, but they make different promises to whoever reads the value next.

```mermaid
flowchart LR
    Input["Requested retries"] --> Check["Is the value absent?"]
    Check -->|Yes| Default["Use three"]
    Check -->|No| Validate["Validate supplied value"]
    Default --> Count["Primitive retry count"]
    Validate -->|Valid| Count
    Validate -->|Invalid| Refuse["Reject the request"]
```

1. **Requested retries** contains either an `Integer` reference or `null`. Pass it to **Is the value absent?** before asking for a number.
2. If **Is the value absent?** answers yes, **Use three** supplies the service default. Zero was not sent, so the service does not treat this as a request to disable retries.
3. If **Is the value absent?** answers no, **Validate supplied value** checks the number the customer actually sent, including zero.
4. **Use three** and a valid result from **Validate supplied value** both produce a **Primitive retry count**. Code that uses that count does not have to handle `null`.
5. An invalid result from **Validate supplied value** goes to **Reject the request** rather than silently turning a bad value into a default.

Java has eight primitive types. Each has a corresponding wrapper in `java.lang`, a package that Java imports automatically.

| Primitive | What it represents | Wrapper |
|---|---|---|
| `boolean` | `true` or `false` | `Boolean` |
| `byte` | Signed 8-bit integer, −128 to 127 | `Byte` |
| `short` | Signed 16-bit integer, −32,768 to 32,767 | `Short` |
| `int` | Signed 32-bit integer, −2³¹ to 2³¹ − 1 | `Integer` |
| `long` | Signed 64-bit integer, −2⁶³ to 2⁶³ − 1 | `Long` |
| `char` | One unsigned 16-bit UTF-16 code unit | `Character` |
| `float` | 32-bit binary floating-point number | `Float` |
| `double` | 64-bit binary floating-point number | `Double` |

A *code unit* is one storage unit in a text encoding. A `char` holds one UTF-16 code unit, not necessarily a whole character as a reader sees it. Binary floating-point types represent numbers with a fixed number of binary digits. Some decimal fractions, including `0.1`, do not have an exact representation in either `float` or `double`. Changing `double` to `Double` does not change that.

The range of a wrapper’s numeric payload is the same as the primitive’s range. An `Integer` can represent absence through a `null` reference, but it cannot hold 3 billion. Use `long` if a count can exceed the range of `int`; use `Long` if that wider count can also be absent. These widths describe the primitive values, not the total memory used by wrapper objects.

Fields belong to a class or an object. Java gives fields initial values when you do not supply them: numeric primitives start at zero, `boolean` starts at `false`, `char` starts at the zero code unit, and reference fields start at `null`. That rule does not let you read an uninitialized local variable, which is a variable declared inside a method or another block. The compiler requires a local variable to be assigned on every path that reaches a read.

In this example, `null` means “use the service default.” That meaning is a decision made by the service, not by `Integer`. If a request format distinguishes an omitted field from an explicitly supplied `null` and the business cares about the difference, a single nullable variable cannot preserve both states.

**Key points**
- Use a primitive when a value is required and its type can represent the full valid range.
- Use a wrapper when a reference is required or `null` carries a deliberate meaning.
- Field defaults initialize storage; they do not define business defaults.

## Write the Conversion Where It Belongs

A *generic type* takes another type as a parameter. For example, `List<Integer>` is an ordered collection whose elements are `Integer` references. Java 25 does not allow `List<int>`. You can still pass an `int` to `List<Integer>.add`: the compiler supplies a boxing conversion because the list expects a reference.

```mermaid
flowchart LR
    Value["Primitive count"] --> Box["Box as Integer"]
    Box --> List["List of Integer"]
    List --> Read["Read Integer reference"]
    Read --> Unbox["Unbox as int"]
    Unbox --> Total["Add to primitive total"]
```

1. **Primitive count** holds the retry count as an `int`, which is convenient for calculations.
2. **Box as Integer** converts that count to a reference because **List of Integer** accepts `Integer` elements, not `int` values.
3. **List of Integer** retains the reference. **Read Integer reference** retrieves it when the code asks for the element again.
4. **Unbox as int** gets the number out of that reference. This step requires a non-null element.
5. **Add to primitive total** uses the resulting `int` as a numeric operand, so the addition itself requires no wrapper.

Here are the explicit and implicit spellings side by side. The list is an `ArrayList`, an implementation that retains its elements in an array of references.

```java
package com.example.retries;

import java.util.ArrayList;
import java.util.List;

public final class RetryHistory {
    public static void main(String[] args) {
        int retries = 3;
        Integer explicitBox = Integer.valueOf(retries);
        int explicitUnbox = explicitBox.intValue();

        List<Integer> history = new ArrayList<>();
        history.add(retries);                 // Boxes the int for the list.
        int first = history.get(0);           // Unboxes the returned Integer.
        int total = first + explicitUnbox;

        System.out.println(total);           // Prints 6.
    }
}
```

Boxing gives you a reference; it does not promise a new object. Unboxing gets the primitive value from an existing wrapper. Wrappers are *immutable*: after an `Integer` represents `3`, nothing can make that same object represent `4`. If you write `boxedRetries++`, Java unboxes the old value, adds one, boxes the result, and assigns a reference back to the variable. Other references to the old object still represent `3`.

For the order API, a field that permits `null` needs a different treatment from a list that the service fills with known counts. Here is the wrong place to unbox:

```java
package com.example.retries;

public final class UnsafeRetryPolicy {
    public int resolve(Integer requestedRetries) {
        if (requestedRetries < 0) {          // Unboxes before checking for null.
            throw new IllegalArgumentException("Retries must not be negative");
        }
        return requestedRetries;             // The int return type also unboxes.
    }
}
```

Calling `resolve(null)` fails at the comparison. The error message about negative retries is never used, because the comparison cannot begin. The same problem can occur in arithmetic, in an assignment to an `int`, or when passing a nullable wrapper to a method that takes an `int`.

Instead, handle absence while you still have a reference, then validate the primitive value. This implementation also rejects counts above five: even a valid `int` can be an invalid retry policy.

```java
package com.example.retries;

public final class RetryPolicy {
    private static final int DEFAULT_RETRIES = 3;
    private static final int MAX_RETRIES = 5;

    public int resolve(Integer requestedRetries) {
        if (requestedRetries == null) {       // Checks the reference, not its value.
            return DEFAULT_RETRIES;
        }

        int retries = requestedRetries;      // Unboxing is now safe.
        if (retries < 0 || retries > MAX_RETRIES) {
            throw new IllegalArgumentException("Retries must be between 0 and 5");
        }
        return retries;
    }
}
```

The return type makes the decision visible to callers. The caller receives a usable count or an exception, never an unresolved `null`. Keep the wrapper farther into the service only if later decisions need to know whether the number was supplied or defaulted.

**Key points**
- `Integer.valueOf(int)` and `Integer.intValue()` make the conversions explicit.
- A `List<Integer>` accepts and returns `Integer` references. Its implementation determines how elements are stored; `ArrayList<Integer>` stores references.
- Check absence before the first expression that needs a primitive, then return a primitive if the result is always present.

## Under the Hood

The Java compiler, `javac`, checks the types required by each expression. When you write `Integer boxed = count`, it sees an `int` on the right and an `Integer` on the left. When you write `int result = boxed`, it sees the reverse. These are conversions the Java language permits in an assignment. The compiler emits ordinary method calls into *bytecode*, the instructions stored in a `.class` file. The Java Virtual Machine (JVM) runs those instructions.

This class isolates the two assignments so you can see what the compiler emits without stepping through collection code.

```java
package com.example.retries;

public final class BoxingTrace {
    public static Integer box(int count) {
        Integer boxed = count;               // javac emits a valueOf call.
        return boxed;
    }

    public static int unbox(Integer boxed) {
        int count = boxed;                   // javac emits an intValue call.
        return count;
    }

    public static void main(String[] args) {
        System.out.println(unbox(box(3)));    // Prints 3.
    }
}
```

The generated `box` method calls `Integer.valueOf(int)` using `invokestatic`, the bytecode instruction for calling a static method. A static method belongs to the class and needs no receiver object. The method hands back a reference. The generated `unbox` method uses `invokevirtual` to call `Integer.intValue()` on the reference it was given. That reference is the *receiver*, the object on which the method is invoked.

```mermaid
sequenceDiagram
    participant App as Caller
    participant Trace as BoxingTrace
    participant Int as Integer
    participant Cache as IntegerCache
    App->>Trace: box with 3
    Trace->>Int: valueOf with 3
    Int->>Cache: Read cached entry for 3
    Cache-->>Int: Reference for 3
    Int-->>Trace: Return Integer reference
    Trace-->>App: Return boxed result
    App->>Trace: unbox with reference
    Trace->>Int: intValue on receiver
    Int-->>Trace: Return int 3
    Trace-->>App: Return primitive result
```

1. **Caller** invokes `box` with the primitive `3`. **BoxingTrace** has an `int` argument, but its method promises to return a reference.
2. **BoxingTrace** calls `valueOf` with `3`. **Integer** now decides how to supply the wrapper, rather than leaving that choice to each caller.
3. **Integer** reads the entry for `3` from **IntegerCache**, a set of reusable wrappers stored in an array. **IntegerCache** supplies the existing reference; this cache hit does not construct a wrapper for the call.
4. **Integer** returns that reference to **BoxingTrace**, which returns the boxed result to **Caller**. Neither return copies the object.
5. **Caller** passes the reference to `unbox` in **BoxingTrace**. **BoxingTrace** invokes `intValue` using the reference as the receiver.
6. **Integer** reads the stored value and returns the primitive `3` to **BoxingTrace**. **BoxingTrace** returns the primitive result to **Caller**; unboxing does not need to consult the cache.

### What Is Prepared and When

At compile time, `javac` checks that the conversions are legal and writes the call instructions. It does not create an `Integer` in your running application. At run time, the JVM loads classes and initializes them as needed. Calling a static method can trigger initialization of its declaring class if it has not already been initialized. The `Integer` cache is a separate implementation detail, backed by the nested `Integer.IntegerCache` class in OpenJDK. Its entries are ready before a cached lookup uses them. That can happen before your application reaches this example; do not assume `main` is the first code to use the cache.

`Integer.valueOf(int)` guarantees caching for `-128` through `127`, inclusive, and may cache other values. A value outside the actual cache range takes the allocation path: the implementation constructs an `Integer` with that value. The range guaranteed by the API tells you that small values can be reused. It tells you nothing useful about whether application code should compare two wrapper references.

### What the Calling Thread Does

Boxing and unboxing are synchronous. The thread evaluating the assignment or method argument does the work and continues with the result. It does not queue work on another thread. When the JVM interprets the bytecode, it uses an *operand stack*, a working area for inputs and results in each method invocation’s frame. The boxing call consumes an `int` and produces a reference. The unboxing call consumes a receiver reference and produces an `int`. If that receiver is `null`, the invocation throws `NullPointerException` without entering `intValue()`.

After a method runs enough to be worth optimizing, the JVM’s just-in-time compiler can translate its bytecode into optimized machine code. It can *inline* small methods, meaning it can use their implementations directly at the call site. It can also use *escape analysis*, which checks whether an object can be observed beyond the code being optimized, to help remove an allocation. So a boxing call in bytecode is not proof that every execution allocates an object. Conversely, if your service retains boxed values in a collection that other code can inspect, do not count on the optimizer removing those wrappers.

### See It Yourself

Save `BoxingTrace` as `src/com/example/retries/BoxingTrace.java`. Compile it, inspect its bytecode with `javap`, then run it:

```bash
javac -d out src/com/example/retries/BoxingTrace.java
javap -classpath out -c com.example.retries.BoxingTrace
java -cp out com.example.retries.BoxingTrace
```

In `box`, look for `invokestatic` and `Integer.valueOf:(I)Ljava/lang/Integer;`. In that method signature, `I` stands for `int` and `Ljava/lang/Integer;` stands for an `Integer` reference. In `unbox`, look for `invokevirtual` and `Integer.intValue:()I`: the method takes no explicit arguments and returns an `int`. To watch the failure path in a debugger, call `BoxingTrace.unbox(null)` and set an exception breakpoint for `NullPointerException`. Execution stops at the unboxing line, not inside `Integer.intValue()`.

**Key points**
- Inspect `javap -c` to find the calls `javac` emits for boxing and unboxing.
- A cached wrapper can avoid allocation; it cannot make a null reference safe to unbox.
- Bytecode shows conversions, not how many objects an optimized run allocates.

## Avoid Production Surprises

At request volume, look for two distinct problems. First, a wrapper can fail the moment an expression asks for a primitive. Second, code that correctly uses wrappers may still spend more memory or processing time than necessary if it moves a large number of values into objects.

A nullable Boolean setting is especially easy to misread. An `if` condition demands a primitive `boolean`, so `if (requested)` unboxes when `requested` is a `Boolean`. If absence means “off,” `Boolean.TRUE.equals(requested)` returns `false` for `null`. If absence means “inherit the account setting,” that same expression silently applies the wrong policy.

```java
package com.example.retries;

public final class RetrySwitch {
    public boolean unsafe(Boolean requested, boolean accountDefault) {
        return requested ? true : accountDefault; // Throws on null and loses explicit false.
    }

    public boolean effective(Boolean requested, boolean accountDefault) {
        if (requested == null) {                  // Only absence inherits the default.
            return accountDefault;
        }
        return requested;                         // Explicit false stays false.
    }
}
```

The `unsafe` method has two separate defects. With `null` it throws; with `false` and an account default of `true`, it enables retries anyway. Check the null, false, and true cases independently. Fixing the exception alone does not prove that the policy is correct.

For performance, consider a service that totals the retries recorded for each delivery in a large batch. The input already consists of required numbers, so a primitive array, an indexed sequence of primitive values, can store them without one reference per element. A generic list may still be the right choice if another API requires one. The improvement is to stop converting values in a computation that does not need references, not to rewrite every collection.

```mermaid
flowchart LR
    Batch["Batch of retry counts"] --> Boxed["Boxed list"]
    Batch --> Plain["Primitive array"]
    Boxed --> Load["Load references and unbox"]
    Plain --> Direct["Load primitive values"]
    Load --> Sum["Accumulate in long"]
    Direct --> Sum
```

1. **Batch of retry counts** contains required numbers. Choose its representation according to how the batch is produced and consumed.
2. **Boxed list** stores references. **Load references and unbox** reads a reference for each element and obtains its numeric value; a `null` element fails here.
3. **Primitive array** stores the values themselves. **Load primitive values** reads each `int` without wrapper references or missing elements.
4. Both paths reach **Accumulate in long**. Summing in `long` allows totals larger than a single `int` can hold, regardless of the input representation.

The boxed counter below is the wrong choice even if the caller must keep its `List<Integer>`: `total += count` unboxes the `Long`, adds using primitive arithmetic, then boxes the updated sum for storage back into `total`. A boxed list and a boxed accumulator are independent choices.

```java
package com.example.retries;

import java.util.List;

public final class RetryTotals {
    public long boxedTotal(List<Integer> counts) {
        Long total = 0L;
        for (int count : counts) {           // Unboxes each list element.
            total += count;                  // Also unboxes and reboxes the sum.
        }
        return total;
    }

    public long totalFromList(List<Integer> counts) {
        long total = 0L;
        for (int count : counts) {
            total += count;                  // The running sum stays primitive.
        }
        return total;
    }

    public long totalFromArray(int[] counts) {
        long total = 0L;
        for (int count : counts) {
            total += count;                  // Neither the input nor the sum needs boxing.
        }
        return total;
    }
}
```

Both list methods assume non-null elements. A list type by itself does not enforce that assumption; for example, `ArrayList<Integer>` accepts `null`. If an upstream API permits it, decide whether to reject or otherwise handle missing elements when you accept the batch. Skipping them or counting them as zero changes the meaning of the total.

An `ArrayList<Integer>` has an array of references plus the wrapper objects those references point to. Multiple entries can share one object. A primitive array has no per-element references. When many distinct wrappers are retained, the list representation can take more memory, require more memory accesses during a scan, and give the garbage collector more objects to track or reclaim. Garbage collection is the JVM’s process for reclaiming storage from objects that are no longer reachable. The actual cost depends on the values, cache reuse, JVM options, and object lifetimes, so do not infer a memory or latency number from the type alone.

If a batch's allocation rate rises under load, first check whether the accumulator is boxed and whether the producer is creating wrappers solely for the consumer to unbox them. If the producer already supplies a list for good reasons, keeping a primitive accumulator may be enough. Copying the entire list to a primitive array for a single pass adds work and temporarily retains both representations. Use representative batches to compare allocation and throughput before changing the interface.

**Key points**
- A nullable `Boolean` needs an explicit absence policy before it becomes a condition.
- Keep loop counters and accumulators primitive when no reference is required.
- Prefer primitive storage for large numeric data you own, but account for the cost of converting existing data.

## What Autoboxing Is NOT

```mermaid
flowchart LR
    Start["Expression has a wrapper"] --> Eq["Two Integer operands with =="]
    Start --> Num["Number required from nullable value"]
    Start --> Range["Arithmetic on large values"]
    Eq --> Ref["Same object or both null"]
    Num --> Null["Check absence first"]
    Range --> Width["Choose the primitive width"]
```

1. **Expression has a wrapper** is the starting point. Read what the surrounding expression asks Java to do before assuming there is a numeric conversion.
2. **Two Integer operands with ==** checks for the **Same object or both null**. It does not compare the numbers.
3. **Number required from nullable value** leads to **Check absence first** because an unboxing call has no receiver if the reference is `null`.
4. **Arithmetic on large values** leads to **Choose the primitive width** because a wrapper does not widen the arithmetic used on its payload.

### Not a Value Comparison

*Reference equality* is true when both operands refer to the same object or both are `null`. *Value equality* asks whether two objects represent equal values according to their `equals` method. With two `Integer` operands, `==` tests reference equality. An `Integer` and a `Long` cannot be compared directly with `==`. With one `Integer` and one `int`, `==` unboxes the wrapper and compares numbers. Changing the type of one operand can therefore change whether the comparison compiles, what it means, or whether it can throw.

```java
package com.example.retries;

import java.util.Objects;

public final class RetryComparison {
    public static void main(String[] args) {
        Integer first = Integer.valueOf(127);
        Integer second = Integer.valueOf(127);
        Integer left = Integer.valueOf(1_000);
        Integer right = Integer.valueOf(1_000);

        System.out.println(first == second);     // Prints true: a cached reference.
        System.out.println(left == right);       // Wrong for value equality: identity.
        System.out.println(Objects.equals(left, right)); // Prints true: equal values.
        System.out.println(left == 1_000);       // Prints true: unboxes left.
    }
}
```

The identity result for `1_000` is not a portable promise. That is why testing the wrong comparison with small numbers can give you confidence in broken code. `Objects.equals(left, right)` supports null references: it returns `true` for two nulls, `false` for one null, and otherwise uses value equality for these `Integer` objects. Only use that rule if two absent values should count as equal in your domain. `Integer` also does not consider `Long` equal to it, even if both wrap the same mathematical number.

### Not a Null Default

A *conditional expression* uses `condition ? first : second` to choose one of two values. Java determines the type of the whole expression from both branches. In the example below, the branches are an `int` and an `Integer`. The expression has type `int`, so Java unboxes the `Integer` if that branch is selected. It does this even though the method returns an `Integer`.

```java
package com.example.retries;

public final class RetryOverride {
    public Integer unsafe(boolean forceDefault, Integer requested) {
        return forceDefault ? 3 : requested;                  // May unbox null.
    }

    public Integer preserveAbsence(boolean forceDefault, Integer requested) {
        return forceDefault ? Integer.valueOf(3) : requested; // Both branches are references.
    }
}
```

`unsafe(false, null)` throws; `preserveAbsence(false, null)` returns `null`. Here, preserving absence is part of the method’s purpose: it applies an override but leaves final resolution to another caller. If you mean to resolve absence instead, use an explicit null check and return `int` as `RetryPolicy` does. A wrapper return type alone does not protect a nullable input from intermediate arithmetic or unboxing.

### Not a Wider Number

*Overflow* occurs when an arithmetic result falls outside the range of its type. For `int` addition, Java retains the low 32 bits of the result; a large positive result can become negative. Boxing the result does not recover those lost bits. Neither does assigning the result to `long` after the addition.

```java
package com.example.retries;

public final class RetryVolume {
    public static void main(String[] args) {
        Integer firstRegion = 1_500_000_000;
        Integer secondRegion = 1_500_000_000;

        long tooLate = firstRegion + secondRegion;              // int addition overflows first.
        long wideEnough = firstRegion.longValue() + secondRegion; // Adds using long.
        System.out.println(tooLate);                            // Prints -1294967296.
        System.out.println(wideEnough);                         // Prints 3000000000.
    }
}
```

In the first assignment, Java unboxes both operands to `int`, adds them, and widens the already-overflowed result to `long`. In the second, `longValue()` supplies a `long` operand before addition, so Java widens the other operand for the calculation. If your contract requires an `int` result and overflow should fail rather than wrap, `Math.addExact(int, int)` throws `ArithmeticException` when the sum does not fit.

**Key points**
- Compare wrapper values with `equals` or `Objects.equals`, not reference `==`.
- Inspect the type of an entire conditional expression, not just the type it returns into.
- Choose the arithmetic type before the operation; boxing and later widening cannot repair overflow.

## Putting It All Together

Design the order service so each type answers one question. The incoming `Integer` says whether there is a requested count. The returned `int` from `RetryPolicy` says how many retries the service allows. An `int[]` holds a batch of resolved counts when every element is required. A `List<Integer>` is appropriate at a separate boundary that requires a generic collection.

```mermaid
flowchart LR
    Request["Nullable retry input"] --> Policy["RetryPolicy"]
    Policy -->|Accepted| Budget["Resolved int budget"]
    Policy -->|Invalid| Error["Policy error"]
    Budget --> Batch["Primitive batch"]
    Batch --> Total["Long running total"]
    Budget -->|Reference required| Report["Boxed report list"]
```

1. **Nullable retry input** passes the requested `Integer` to **RetryPolicy** without unboxing it at the call site.
2. For accepted input, **RetryPolicy** defaults absence or validates the supplied number, then returns a **Resolved int budget**.
3. Invalid numbers sent to **RetryPolicy** produce a **Policy error**. The service does not turn them into budgets or include them in a total.
4. A **Resolved int budget** can go into a **Primitive batch** with other required counts. The batch feeds a **Long running total**, stored in primitive `long` so the addition has a wider range.
5. A **Resolved int budget** is boxed only on the branch into **Boxed report list**, where the collection requires references.

The following example handles three accepted requests and shows the results independently of any HTTP framework. It uses the `RetryPolicy` and `RetryTotals` classes defined earlier.

```java
package com.example.retries;

import java.util.ArrayList;
import java.util.List;

public final class DeliveryRetryExample {
    public static void main(String[] args) {
        RetryPolicy policy = new RetryPolicy();
        int[] budgets = {
            policy.resolve(null),             // Missing becomes the default of 3.
            policy.resolve(0),                // Explicit zero never becomes the default.
            policy.resolve(2)
        };

        long total = new RetryTotals().totalFromArray(budgets);
        List<Integer> report = new ArrayList<>(budgets.length);
        for (int budget : budgets) {
            report.add(budget);               // Box where the report API needs references.
        }

        System.out.println(report);           // Prints [3, 0, 2].
        System.out.println(total);            // Prints 5.
    }
}
```

The report preserves the difference between the defaulted count of three and the explicit zero. It does not preserve whether a count of three came from the customer or the default. If the service must explain that distinction later, record the source when you resolve the count. Turning it back into an `Integer` cannot restore information you already discarded.

When reviewing code like this, look first at what happens for `null`, zero, and an out-of-range request. Then follow each value into its first comparison, calculation, or collection. At that point, the type should tell the next reader whether absence is still possible and whether converting to an object serves a purpose.

**Key points**
- Keep the nullable wrapper at the boundary where absence still carries information.
- Resolve and validate once; pass a primitive to code that needs a definite number.
- Box for an interface that requires references, not merely because that is how the value arrived.
