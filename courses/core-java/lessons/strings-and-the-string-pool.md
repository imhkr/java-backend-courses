# Strings and the String Pool

Your order service reads a status from a message. When the status is `PAID`, the service releases the order for fulfillment. The first test passes `"PAID"` directly to the status check, and the order moves forward.

The first real message takes a different path. A decoder turns the bytes in the message into a Java `String`, the type Java uses for text. The debugger shows `PAID`, but the check returns `false`. The code used `==`, which asks whether two references point to the same object, not whether those objects contain the same text.

You change the check to `"PAID".equals(status)`. Now the test and the real message agree. You also add a test that decodes bytes, so the test no longer depends on both sides getting their text from Java source code.

That leaves a useful question: why did the original test pass? The Java Virtual Machine (JVM), which runs the compiled application, can share the object for text written directly in source. That sharing is deliberate. It just isn't the rule for deciding whether two strings mean the same thing.

**The string pool is a JVM-wide collection of canonical `String` objects, with one shared representative for each distinct text value admitted to the pool.**

## Same Text, Different Objects

A *string literal* is text written between double quotes in Java source, such as `"PAID"`. A *reference* is a value that points to an object. Two variables can hold references to the same object, or they can point to separate objects that happen to contain equal text.

*Identity* answers “Is this the same object?” For `String` references, that's what `==` checks. *Content equality* answers “Do these objects contain the same sequence of text?” That's what `String.equals` checks. The order service needs the second answer.

```mermaid
flowchart LR
    Literal["literal"] --> First["String A: PAID"]
    Decoded["decoded"] --> Second["String B: PAID"]
    First --> Identity["Identity: different"]
    Second --> Identity
    First --> Content["Content: equal"]
    Second --> Content
```

1. `literal` points to `String A: PAID`, the shared object Java gives the literal.
2. `decoded` points to `String B: PAID`, the separate object explicitly constructed from bytes in this example.
3. Both objects feed into `Identity: different`: `==` returns `false` because the references point to different objects.
4. Both objects also feed into `Content: equal`: `equals` returns `true` because their text matches.

The example uses UTF-8, a standard way to encode Unicode text as bytes. It produces the bytes from a literal to keep the example self-contained, then explicitly constructs a string from those bytes to model what happens at an input boundary.

```java
package com.example.strings;

import java.nio.charset.StandardCharsets;

public class StatusChecks {
    static boolean isPaidByIdentity(String status) {
        return status == "PAID"; // Wrong: checks which object status points to.
    }

    static boolean isPaid(String status) {
        return "PAID".equals(status); // Right: checks the text.
    }

    public static void main(String[] arguments) {
        String literal = "PAID";
        byte[] message = literal.getBytes(StandardCharsets.UTF_8);
        String decoded = new String(message, StandardCharsets.UTF_8);

        System.out.println(isPaidByIdentity(literal)); // true
        System.out.println(isPaidByIdentity(decoded)); // false
        System.out.println(isPaid(decoded));           // true
        System.out.println(isPaid(null));              // false
    }
}
```

Every occurrence of the literal `"PAID"` refers to the same pooled object within this JVM. That is why `isPaidByIdentity(literal)` prints `true`. The explicit `new String(...)` constructs a distinct object, so the identity check fails on `decoded`. A real decoder need not follow this exact construction path. The point is that the status check must work no matter how the string was obtained.

`null` means that a reference points to no object. Putting the known non-null literal before `.equals` lets the check return `false` for a missing status. Writing `status.equals("PAID")` would be fine if the caller guarantees a non-null status, but it throws `NullPointerException` if that guarantee is broken. Whether a missing status should mean `false` or be rejected outright is a separate decision.

**Key points**
- `==` is true if both references point to the same object or both are `null`; `String.equals` compares text and returns `false` for a `null` argument.
- A test made entirely of literals can pass even when the comparison is wrong.
- `"PAID".equals(status)` safely returns `false` for a `null` status.

## Strings Don't Change When You Work on Them

A `String` is *immutable*: the text in an existing string object cannot change. That makes sharing safe. If ten callers hold the pooled `"PAID"` reference, no caller can turn that object's text into `"PENDING"` for the other nine.

A variable can still be reassigned to point to another string. Those are two different operations: changing what a variable refers to is allowed; changing the text inside a `String` is not. When a method such as `strip()` removes leading or trailing whitespace, you have to use its return value.

```mermaid
flowchart TD
    Raw["raw: padded PAID"] --> Strip["Call raw.strip"]
    Strip -->|"Ignore the result"| Discard["raw still points to padded PAID"]
    Strip -->|"Save the result"| Keep["cleaned points to PAID"]
    Keep --> Compare["Compare cleaned by content"]
```

1. `raw: padded PAID` starts with a space on either side. `Call raw.strip` computes the text without those spaces.
2. `Ignore the result` leaves `raw still points to padded PAID`: nothing assigns a different reference to `raw`, and its object cannot change.
3. `Save the result` assigns the returned reference so `cleaned points to PAID`. The original `raw` still points to the padded text.
4. `Compare cleaned by content` uses `equals` to check the newly prepared value.

```java
package com.example.strings;

public class StatusText {
    public static void main(String[] arguments) {
        String raw = " PAID ";
        raw.strip(); // Wrong: discards the result.

        String cleaned = raw.strip(); // Right: uses the result.
        System.out.println(raw.length());           // 6
        System.out.println(cleaned.length());       // 4
        System.out.println("PAID".equals(cleaned)); // true

        String prefix = cleaned.substring(0, 2);   // Index 2 is excluded.
        System.out.println(prefix);                 // PA
        System.out.println("status=" + cleaned);    // status=PAID
    }
}
```

Only strip spaces if the input rules say they are insignificant. If a message must contain exactly `PAID`, turning `" PAID "` into `"PAID"` hides an error. Immutability tells you how to apply a transformation; it doesn't tell you whether that transformation is allowed.

There is also a detail in `length()` and `substring()` that `PAID` doesn't expose. Unicode assigns each character a number called a *code point*. Java indexes strings in *UTF-16 code units*, the pieces used by one Unicode encoding. Some code points need two of those units. An encoded message can have yet another size, measured in bytes.

```java
package com.example.strings;

import java.nio.charset.StandardCharsets;

public class TextLengths {
    public static void main(String[] arguments) {
        String label = "A\uD834\uDD1E"; // A plus the musical symbol U+1D11E.

        System.out.println(label.length());                           // 3
        System.out.println(label.codePointCount(0, label.length()));   // 2
        System.out.println(label.getBytes(StandardCharsets.UTF_8).length); // 5

        int boundary = label.offsetByCodePoints(0, 2);
        System.out.println(label.substring(0, boundary).equals(label)); // true
    }
}
```

Here `substring(0, 2)` would keep `A` and only the first half of the musical symbol's two-unit representation. `offsetByCodePoints(0, 2)` finds the boundary after both code points. For an ASCII status such as `PAID`, the counts happen to agree. If you're enforcing a byte limit on a message, count bytes in the encoding you actually send; don't carry that ASCII assumption into customer names or free text.

**Key points**
- A `String` object's text cannot change, but a variable can be assigned another reference.
- Keep the result of a string operation, and only transform input when the input rules permit it.
- `length()` and substring indexes use UTF-16 code units, not Unicode code points or UTF-8 bytes.

## Under the Hood

Five lines of Java can give you equal text through five different routes: loading a literal, evaluating a constant expression, joining text at run time, copying with a constructor, and asking for a canonical reference. To see why their identities differ, start with what the compiler can know before the program runs.

```java
package com.example.strings;

public class PoolTrace {
    public static void main(String[] arguments) {
        String literal = "PAID";
        final String prefix = "PA";
        String folded = prefix + "ID";  // The compiler knows the whole value.
        String suffix = loadSuffix();
        String joined = prefix + suffix; // This concatenation runs at run time.
        String copied = new String(literal);
        String canonical = joined.intern(); // Use the returned reference.

        System.out.println(literal == folded);     // true
        System.out.println(literal == joined);     // false
        System.out.println(literal.equals(joined)); // true
        System.out.println(literal == copied);     // false
        System.out.println(literal == canonical);  // true
    }

    private static String loadSuffix() {
        return "ID";
    }
}
```

### What the Compiler Writes

A *constant expression* is an expression Java's language rules allow the compiler to evaluate at compile time. A `final String` initialized with a constant expression is a *constant variable*. In `PoolTrace`, `prefix` qualifies, so `prefix + "ID"` is a constant expression. `javac`, the Java compiler, computes `"PAID"` and emits a literal load for `folded`. This is called *constant folding*.

The compiler writes a *class file*, a binary file that includes the JVM instructions, called *bytecode*, and a table of constants and symbolic information, called the *class-file constant pool*. A `CONSTANT_String` entry for `"PAID"` points to a `CONSTANT_Utf8` entry containing the encoded text. Neither entry is a Java `String` object. The entries tell the JVM what value the bytecode needs.

A method call is not a constant expression. `loadSuffix()` happens to return `"ID"` every time, but that does not make `prefix + suffix` a constant expression. Even making `suffix` `final` would not change that. Java preserves the identity difference between a literal and the result of this run-time concatenation.

### What the JVM Does

When the JVM loads a class, it creates that class's *run-time constant pool*, its in-memory representation of the class-file information. That pool belongs to the class. The string pool is a different structure shared by classes in the JVM. In HotSpot, the JVM implementation used by common JDK distributions, `StringTable` is responsible for the shared lookup by text.

The trace below shows resolution, meaning the step that turns the literal's constant-pool entry into a reference to an actual object, on first use. Class loading does not require every literal in the application to become a `String` before `main` starts.

```mermaid
sequenceDiagram
    participant App as main
    participant VM as JVM
    participant Pool as StringTable
    participant Join as Concat target
    App->>VM: Load PAID literal
    opt PAID entry is not yet resolved
        VM->>Pool: Find or establish canonical PAID
        Pool-->>VM: Canonical PAID
    end
    VM-->>App: Literal reference
    App->>VM: Load folded literal
    VM-->>App: Same literal reference
    App->>VM: Execute dynamic concat
    VM->>Join: Invoke concat target
    Join-->>App: Distinct String reference
    App->>VM: Call intern on joined
    VM->>Pool: Look up equal PAID
    Pool-->>VM: Canonical PAID
    VM-->>App: Pooled reference
```

1. `main` loads the `PAID` literal. The `JVM` executes `ldc`, a bytecode instruction that loads a constant. If the entry needs resolving, the `JVM` consults `StringTable`, which finds or establishes `Canonical PAID`. The `JVM` gives `main` the `Literal reference`.
2. `main` loads the folded literal. The `JVM` gives it the `Same literal reference`: both loads ask for the same pooled text, and a resolved entry can be reused without looking the text up again.
3. `main` executes the dynamic concatenation. The `JVM` invokes the `Concat target`, the operation linked to that bytecode instruction. The target returns a `Distinct String reference` to `main`; the result has the right text but does not get its identity from the pool.
4. `main` calls `intern` on `joined`. The `JVM` asks `StringTable` to look up equal `PAID` text. `StringTable` returns `Canonical PAID`, and the `JVM` passes the `Pooled reference` back to `main` for assignment to `canonical`.

For this run-time concatenation, Java 25's `javac` emits `invokedynamic`, an instruction whose operation is linked at run time. The first time the JVM needs to link this instruction, it uses a *bootstrap method*, a method that supplies the callable operation. Here that method is `StringConcatFactory.makeConcatWithConstants`. The linked operation can then be reused at the same instruction. Reusing the operation is not the same as reusing its result: the operation still builds the text for the current input.

The explicit copy takes another route. `new String(literal)` uses a constructor and gives you a different `String` object, even though HotSpot's JDK can share the existing object's backing bytes. Calling `intern()` takes a different route again: HotSpot enters the VM through `JVM_InternString` and consults `StringTable`. If an equal pooled string exists, the method returns it. Otherwise, the receiver becomes the representative and is returned. The call does not reassign `joined` or redirect any other references to it.

### What Is Shared, and Who Does the Work

The `String` objects themselves are ordinary objects on the *heap*, the JVM-managed memory for objects. In the Java 25 JDK, a `String` stores its contents in a `byte[]` with a representation marker. With compact strings enabled, text that fits in Latin-1, a one-byte encoding for a subset of Unicode, uses one byte per UTF-16 code unit. Other text uses the UTF-16 representation. This changes storage, not the public behavior of `length()`, indexing, or equality.

`StringTable` uses a hash-based lookup: a number computed from the text helps narrow the search, but matching the number alone is not enough to establish equality. Two threads can reach the table with different objects containing the same new value. The table must settle on one canonical reference for both callers. An explicit `intern()` runs as part of the calling thread's work, whether that is `main` or a request thread. It isn't queued for a separate service to process later.

A plain `String.equals` call does not need this shared table. It can succeed immediately when both references point to the same object. Otherwise, it determines equality from the strings' contents. That independence is why values decoded on different requests, or produced by different applications, can be compared without coordinating how they were created.

### See It Yourself

Save the example as `PoolTrace.java` and run these commands with a Java 25 JDK. `javap` displays what `javac` put in the class file.

```bash
javac --release 25 -d out PoolTrace.java
javap -c -v -classpath out com.example.strings.PoolTrace
java -cp out com.example.strings.PoolTrace
```

In the `javap` display, find the constant-pool entry for `PAID` and the literal loads for `literal` and `folded`. Then find `invokedynamic` and the `StringConcatFactory` entry in `BootstrapMethods`, followed in the method body by the constructor call and the call to `String.intern`. The program's five results show which of those paths returned the same object and which only returned the same text.

**Key points**
- The class-file constant pool describes literals; HotSpot's `StringTable` supplies canonical string references.
- Constant string expressions are folded and pooled; nonconstant concatenation does not pool its result.
- `intern()` returns a reference. It does not change the receiver or reassign the caller's variable.

## Strings Under Load

Suppose the reconciliation job writes one line per status in a batch. With two statuses, almost any implementation looks cheap. With a much larger batch, the question is whether each new line copies just the new text or all the text you've already assembled.

*Concatenation* joins text into one string. Use `+` for a small expression such as `"status=" + cleaned`. If you repeatedly concatenate onto the growing result in a loop, an execution that materializes each intermediate string has to reproduce the accumulated prefix each time. With equally sized lines, the total text copied grows with the sum of the prefix sizes, not just with the final size.

A `StringBuilder` is a mutable text buffer: it keeps storage that can be extended as you append. Use one builder for the batch and call `toString()` when you need an immutable result.

```mermaid
flowchart TD
    Batch["Batch of statuses"] --> Method{"Build method"}
    Method -->|"Repeated plus"| Prefix["Rebuild accumulated prefix"]
    Method -->|"One builder"| Buffer["Append to growing buffer"]
    Prefix --> Result["Final String"]
    Buffer --> Result
```

1. `Batch of statuses` reaches `Build method`, where the code chooses how to assemble the same output text.
2. `Repeated plus` goes to `Rebuild accumulated prefix`: each loop iteration constructs a result containing the previous text and the new line.
3. `One builder` goes to `Append to growing buffer`: each iteration adds the new line to the same buffer. The buffer may occasionally need to grow.
4. Both paths reach `Final String`. The repeated-plus path returns the last intermediate result; the builder path produces a string once, after appending all the lines.

```java
package com.example.strings;

import java.util.List;

public class StatusLines {
    public static String concatenateInLoop(List<String> statuses) {
        String lines = "";
        for (String status : statuses) {
            lines = lines + status + "\n"; // Rebuilds the growing prefix.
        }
        return lines;
    }

    public static String buildLines(List<String> statuses) {
        StringBuilder lines = new StringBuilder();
        for (String status : statuses) {
            lines.append(status).append('\n'); // Reuses one mutable buffer.
        }
        return lines.toString();
    }

    public static void main(String[] arguments) {
        System.out.print(buildLines(List.of("PAID", "PENDING")));
    }
}
```

Both methods produce `PAID` and `PENDING` on separate lines for that input. The builder is local to the call, so concurrent jobs don't share it. It still needs memory for the buffer and the result. If a batch can grow without a useful bound and the destination accepts incremental writes, send lines as you produce them rather than keeping the whole report in memory.

The pool raises a separate load question: should the service intern order IDs so it can use `==`? For a one-off comparison, no. The service already has two strings. Interning introduces shared lookups and may add table entries, even when the value won't be seen again.

```java
package com.example.strings;

public class OrderIdChecks {
    public static boolean matchesByInterning(String storedId, String receivedId) {
        return storedId.intern() == receivedId.intern(); // Two pool lookups.
    }

    public static boolean matchesByValue(String storedId, String receivedId) {
        return storedId.equals(receivedId); // Compare the IDs directly.
    }
}
```

The first method gives the right equality result when both IDs are non-null, but it takes a detour through a JVM-wide data structure. With many distinct IDs arriving across concurrent requests, the callers pay for those lookups, insertions, and associated memory management. The candidate strings usually had to be decoded before any of that work could happen. The second method assumes the stored ID is non-null and returns `false` for a missing received ID without touching the pool.

Explicit interning can make sense when a measured memory problem comes from keeping many equal strings alive and the set of distinct values is small. You get the benefit only if the code retains the pooled references instead of the duplicate objects. For short-lived request text or mostly unique IDs, don't introduce interning as a default.

**Key points**
- Use `+` for short expressions and one `StringBuilder` for repeated appends.
- A builder reduces repeated copying; it doesn't make an unbounded result fit in memory.
- Compare ordinary request strings by value without adding pool work.

## What the String Pool Is NOT

### A Registry of Every String

A pooled `"PAID"` and a separately decoded `"PAID"` can both exist. The JVM doesn't redirect every reference to a string just because its contents match a pool entry. The `literal == joined` result in `PoolTrace` stays `false`: the pooled reference returned by `intern()` went into `canonical`, not `joined`.

Pooled doesn't mean immortal, either. HotSpot's table does not by itself keep an ordinary dynamically interned string alive forever. A string can stay reachable for other reasons, such as a reference from a live class or an application collection. Garbage collection, the JVM's reclamation of memory for objects that are no longer needed, is not an application-controlled expiration policy. Use an application-owned structure if you need limits or predictable removal.

### A Unicode Normalizer

*Unicode normalization* rewrites equivalent Unicode sequences into a chosen standard form. For instance, a precomposed `é` and an `e` followed by a combining acute accent can look the same to a reader. They are not the same sequence of code units. The string pool keeps them separate.

```mermaid
flowchart LR
    Composed["Composed: U+00E9"] -->|"intern"| First["Canonical composed value"]
    Decomposed["Decomposed: U+0065 U+0301"] -->|"intern"| Second["Canonical decomposed value"]
```

1. `Composed: U+00E9` contains one code point. Its `intern` call returns `Canonical composed value`, the representative for that exact sequence.
2. `Decomposed: U+0065 U+0301` contains two code points. Its `intern` call returns `Canonical decomposed value`, the representative for that exact sequence.
3. `Canonical composed value` and `Canonical decomposed value` are different objects because `intern` compares the sequences as written rather than normalizing them.

```java
package com.example.strings;

import java.text.Normalizer;

public class TextNormalization {
    public static void main(String[] arguments) {
        String composed = "\u00E9";
        String decomposed = "e\u0301";

        System.out.println(composed.equals(decomposed));           // false
        System.out.println(composed.intern() == decomposed.intern()); // false

        String normalized = Normalizer.normalize(decomposed, Normalizer.Form.NFC);
        System.out.println(composed.equals(normalized));           // true
    }
}
```

NFC is a standard normalization form that uses composed characters where the rules permit. In this example only one side needs work because `composed` is already in that form. If your product considers equivalent spellings the same, choose a normalization rule and apply it consistently before comparing. Don't add normalization to an exact protocol field just because it helps with user-facing text.

### A Validator for Business Values

A *business value* is a value your application recognizes for a specific purpose, such as a supported order status. Interning `PADI` doesn't reject the typo. It asks for a representative of `PADI`. The table doesn't know which status should release an order, or whether lowercase text or surrounding spaces are acceptable.

Validate those rules at the point where external text enters your application. If a field has a small, fixed set of accepted names, map the recognized strings to values in a dedicated Java type. That keeps the decision about what is allowed out of the text storage mechanism.

**Key points**
- Pooling doesn't find and replace all equal strings, and it isn't an expiration policy.
- Equal-looking text can have different Unicode sequences that intern to different objects.
- The pool recognizes exact text, not valid order statuses.

## Putting It All Together

The order service can compare `"PAID".equals(status)` directly if that's the only check it needs. If several parts of the service act on a fixed set of statuses, use an `enum`, a Java type with a fixed set of named constants. Decode the message into text, check the text once at the boundary, then pass the recognized value to the rest of the application.

In this contract, only `PAID` and `PENDING` are valid. A missing value, typo, or lowercase variant is rejected rather than silently treated as a pending order.

```mermaid
flowchart TD
    Field["Status field"] -->|"Present bytes"| Decode["Decode UTF-8 text"]
    Decode --> Check{"Check exact status text"}
    Field -->|"Missing: pass null"| Check
    Check -->|"PAID"| Paid["OrderStatus.PAID"]
    Check -->|"PENDING"| Pending["OrderStatus.PENDING"]
    Check -->|"Missing or any other value"| Reject["Reject the status"]
```

1. If the status field is present, decode its bytes as UTF-8 and pass the resulting string to the parser. If the field is missing, skip decoding and pass `null` to the parser.
2. `Check exact status text` checks the decoded value by content, without relying on whether the decoder returned a pooled object.
3. The `PAID` branch returns `OrderStatus.PAID`, the constant the fulfillment code can recognize.
4. The `PENDING` branch returns `OrderStatus.PENDING`, a valid status that does not trigger fulfillment.
5. `Missing or any other value` goes to `Reject the status`, so the caller can't mistake an invalid value for a valid one.

```java
package com.example.strings;

import java.nio.charset.StandardCharsets;

public enum OrderStatus {
    PAID,
    PENDING;

    public static OrderStatus fromWire(String status) {
        if ("PAID".equals(status)) {
            return PAID;
        }
        if ("PENDING".equals(status)) {
            return PENDING;
        }
        throw new IllegalArgumentException("Unknown order status");
    }

    public static void main(String[] arguments) {
        byte[] fieldBytes = "PAID".getBytes(StandardCharsets.UTF_8);
        String decoded = new String(fieldBytes, StandardCharsets.UTF_8);
        OrderStatus status = OrderStatus.fromWire(decoded);

        System.out.println(status == OrderStatus.PAID); // true: enum identity.
        System.out.println(OrderStatus.fromWire("PENDING")); // PENDING

        try {
            OrderStatus.fromWire("paid"); // Rejects a case mismatch.
        } catch (IllegalArgumentException exception) {
            System.out.println(exception.getMessage()); // Unknown order status
        }
    }
}
```

This code uses the two kinds of comparison on purpose. At the boundary, `equals` checks text against the protocol. After parsing, `==` checks which named enum constant you have; each constant of that enum type is a single object. Neither step needs to intern input.

Keep the decoded-input test even after introducing the enum. A test that passes `OrderStatus.PAID` directly can prove that fulfillment handles a paid order, but it can't prove that incoming `PAID` text maps to the constant. Those are separate behaviors, and the bug in the opening story lived in the connection between them.

**Key points**
- Validate external text by content, regardless of where its `String` object came from.
- Map a fixed vocabulary to an enum when that makes the rest of the application clearer.
- Test the input path with decoded text, not only with literals or enum constants.
