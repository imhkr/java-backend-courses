# Pattern Matching and Switch Expressions

A Java service receives shipment updates and turns each one into a customer-facing message. The first update it supports is `PickedUp`: it carries a tracking ID and a depot name. The handler checks the update’s type, casts it, and then calls two accessors to get the values it needs.

Two more update types arrive: `Delayed` and `Delivered`. The handler grows into a chain of type checks, and a fallback returns `"Status unavailable"` if nothing matches. Months later, another developer adds a new update type. The handler still compiles, so customers discover the missing branch before the team does.

You want the compiler to catch that omission. You also want the code that recognizes a `Delayed` update to give you its tracking ID and delay in minutes, without asking you to repeat the type name in a cast.

The revised handler lists the update types the service supports and returns a message directly from each branch. A delay of 60 minutes or more gets its own branch. An absent update gets an explicit response instead of being confused with a new type the service forgot to handle.

**Pattern matching tests a value and binds the parts that match, while a switch expression uses the selected branch to produce a value.**

## From Type Checks to Patterns

A pattern describes what a value must look like and which names become available if the test succeeds. A *type pattern* checks whether a value belongs to a reference type and binds the whole value to a variable of that type. A *record pattern* checks for a record type and matches its components, so you can bind the individual values instead.

Start with the shipment updates. A record is a class that declares its data components in its header and provides an accessor for each one. A sealed interface restricts which classes can implement it directly. Here, the only permitted implementations are the three records nested in `ShipmentUpdate`.

```java
package com.example.shipment;

public sealed interface ShipmentUpdate
        permits ShipmentUpdate.PickedUp, ShipmentUpdate.Delayed, ShipmentUpdate.Delivered {

    record PickedUp(String trackingId, String depot) implements ShipmentUpdate {}

    record Delayed(String trackingId, int minutes) implements ShipmentUpdate {}

    record Delivered(String trackingId, String recipient) implements ShipmentUpdate {}
}
```

The old handler separates the type test from the cast. The pattern version puts them together. This is useful even if you have only one question to ask and no reason to introduce a `switch`.

```java
package com.example.shipment;

import com.example.shipment.ShipmentUpdate.Delayed;

public final class DelayChecks {

    public boolean needsAttentionWithCast(ShipmentUpdate update) {
        if (update instanceof Delayed) {
            Delayed delayed = (Delayed) update; // Repeats the type from the test.
            return delayed.minutes() >= 60;
        }
        return false;
    }

    public boolean needsAttentionWithPattern(ShipmentUpdate update) {
        return update instanceof Delayed delayed && delayed.minutes() >= 60;
    }

    public String delayDetails(ShipmentUpdate update) {
        if (!(update instanceof Delayed(var trackingId, var minutes))) {
            return "Not a delay";
        }
        return trackingId + ": " + minutes + " min";
    }
}
```

The variable `delayed` is available on the right side of `&&` because Java evaluates that side only after the match succeeds. This is *flow scoping*: Java’s rules for expressions and statements determine where a successful match puts a pattern variable in scope. The right side of `||` would not have that guarantee; it runs when the left side is false.

In `delayDetails`, the negated test returns early whenever the pattern does not match. Any path reaching the last line must therefore have both `trackingId` and `minutes` bound. The `var` in each component position tells the compiler to infer its type from the record declaration: `String` for `trackingId`, `int` for `minutes`. These are statically typed local variables, not values with types chosen at run time.

```mermaid
flowchart TD
    Update["Shipment update"] --> Check["Match Delayed record"]
    Check -->|Matches| Bind["Bind trackingId and minutes"]
    Check -->|Does not match| Other["Return Not a delay"]
    Bind --> Details["Return delay details"]
```

1. `Shipment update` is the value passed to `delayDetails`. It can refer to a shipment record or be `null`.
2. `Match Delayed record` tests for a non-null `Delayed` before trying to read its components.
3. On the `Matches` path, `Bind trackingId and minutes` makes the component values available as local variables.
4. On the `Does not match` path, `Return Not a delay` exits without using variables that were never bound.
5. `Return delay details` is reached only after both bindings succeed, so it can format the two values without a cast.

A failed pattern is not the same as a failed cast. For this `instanceof` example, an update of another type or a `null` reference makes the test false. There is no attempt to extract delay components from that value. A cast, by contrast, does not offer a false branch: casting an incompatible non-null value throws `ClassCastException`.

**Key points**
- A type pattern binds the whole matching value; a record pattern can bind its components.
- Pattern variables are in scope only where the compiler can prove the match succeeded.
- Use `instanceof` when you have one focused question, not a decision across several alternatives.

## Make the Switch Produce a Value

A switch *selector* is the expression inside `switch (...)`. Java evaluates it once and uses its value to choose an arm, which is a case label and its associated body. A *switch expression* produces a value; a switch statement instead runs code as a statement. The arrow syntax works for both, so the arrow alone does not tell you which one you are reading.

The first version of the shipment formatter has two separate problems: it assigns the result to a variable declared outside the switch, and it uses `default` to accept updates it does not know how to describe. An arrow-style statement would remove the need for `break`, but it would not fix the fallback.

```java
package com.example.shipment;

import com.example.shipment.ShipmentUpdate.Delayed;
import com.example.shipment.ShipmentUpdate.PickedUp;

public final class LegacyShipmentMessages {

    public String format(ShipmentUpdate update) {
        String message;
        switch (update) {
            case null:
                message = "No shipment update";
                break;
            case PickedUp pickedUp:
                message = pickedUp.trackingId() + " picked up at " + pickedUp.depot();
                break;
            case Delayed delayed:
                message = delayed.trackingId() + " delayed " + delayed.minutes() + " min";
                break;
            default:
                message = "Status unavailable"; // Also accepts future update types.
        }
        return message;
    }
}
```

For the revised formatter, let the whole switch be the value returned by the method. A *guard* is a boolean condition introduced by `when` after a pattern. Java checks it only after that pattern matches and its variables are available. Put the narrower `Delayed` arm first and the unguarded `Delayed` arm second.

```java
package com.example.shipment;

import com.example.shipment.ShipmentUpdate.Delayed;
import com.example.shipment.ShipmentUpdate.Delivered;
import com.example.shipment.ShipmentUpdate.PickedUp;

public final class ShipmentMessages {

    public String format(ShipmentUpdate update) {
        return switch (update) {
            case null -> "No shipment update";
            case PickedUp(var trackingId, var depot) ->
                    trackingId + " picked up at " + depot;
            case Delayed(var trackingId, var minutes) when minutes >= 60 -> {
                int hours = minutes / 60;
                int remainingMinutes = minutes % 60;
                yield trackingId + " delayed " + hours + " h " + remainingMinutes + " min";
            }
            case Delayed(var trackingId, var minutes) -> // Covers delays below 60 minutes.
                    trackingId + " delayed " + minutes + " min";
            case Delivered(var trackingId, var recipient) ->
                    trackingId + " delivered to " + recipient;
        };
    }
}
```

An expression after `->` supplies the result directly. When an arm needs a block, `yield` supplies the result of the enclosing switch expression. It does not return from the method; the outer `return` does that. A branch may also throw instead of producing a result. Arrow arms do not fall through from one body to the next.

A switch expression must be *exhaustive*: the compiler must be able to account for the selector’s possible non-null values through the case labels. Here the compiler knows the three permitted implementations of `ShipmentUpdate`. The unguarded delay case is necessary because `minutes >= 60` does not cover all `Delayed` values. If you add a permitted type and recompile the formatter, the missing case becomes a compile error instead of a generic customer message.

```mermaid
flowchart TD
    Select["Evaluate update"] --> Case["Choose matching arm"]
    Case -->|null| Missing["No shipment update"]
    Case -->|PickedUp| Pickup["Pickup message"]
    Case -->|Delayed at least 60 min| Long["Hours and minutes"]
    Case -->|Other Delayed| Short["Minutes only"]
    Case -->|Delivered| Delivery["Delivery message"]
```

1. `Evaluate update` reads the selector once. Checking another candidate arm does not reevaluate it.
2. `Choose matching arm` uses `case null` for an absent update and tests the relevant patterns for a non-null value.
3. The `null` branch produces `No shipment update` without reading any record components.
4. The `PickedUp` branch binds the tracking ID and depot. `Pickup message` combines them into the result.
5. For `Delayed at least 60 min`, the record pattern binds the minutes before the guard runs. `Hours and minutes` computes both parts and yields the result.
6. For `Other Delayed`, the first guard was false. The unguarded delay arm matches, and `Minutes only` returns the shorter message.
7. The `Delivered` branch binds the tracking ID and recipient. `Delivery message` combines them into the result.

The order of the delay cases is also checked at compile time. *Dominance* is a compile-time check. In this example, an earlier unguarded `Delayed` pattern dominates a later guarded version of the same pattern. Java does not infer dominance from arbitrary guard logic. Putting the unguarded `Delayed` pattern first would make the guarded case unreachable, and the compiler rejects that ordering. Do not expect the compiler to prove that two different arithmetic guards are complementary; give the type an unguarded case when you need to cover what remains.

**Key points**
- Use a switch expression when the decision has a result; use `yield` to produce that result from a block arm.
- Put guarded special cases before their unguarded fallback of the same type.
- For a sealed model you own, omit `default` when every new type deserves an explicit decision.

## Under the Hood

There are two distinct events: `javac` compiles the source into a class file, and the Java Virtual Machine (JVM) executes that class file. When `javac` reads `ShipmentMessages.format`, it checks the pattern types, determines where the bindings are in scope, checks case dominance, and verifies exhaustiveness against the sealed interface. None of those checks waits for a request or depends on the shipment updates the service happens to receive.

At run time, Java first evaluates the selector and handles the explicit null alternative as part of dispatch. For the type-pattern dispatch in this example, `javac` emits an `invokedynamic` instruction linked through `java.lang.runtime.SwitchBootstraps.typeSwitch`. An *invokedynamic call site* is a location in the bytecode whose target is linked at run time. Its *bootstrap method* supplies that target. Here, `typeSwitch` returns a `java.lang.invoke.CallSite` that supplies a method handle, an executable reference to the dispatch operation.

What is known ahead of time is the sequence of labels for the dispatch site. Candidate type labels are represented by class constants in the class file’s bootstrap arguments. What is not known until execution is the selector object and, if a candidate fails its guard, the position from which to resume searching. The JVM links the site when it needs to execute it, rather than building a fresh dispatcher for each shipment. Starting the application does not require it to call `format` or link this site.

```mermaid
sequenceDiagram
    participant App as Caller
    participant Fmt as format
    participant Bsm as Bootstrap
    participant Match as Type dispatch
    participant Rec as Delayed record
    App->>Fmt: Pass a 25 min delay
    opt First execution at this site
        Fmt->>Bsm: JVM links the call site
        Bsm-->>Fmt: Supply dispatch target
    end
    Fmt->>Match: Find first candidate
    Match-->>Fmt: Guarded Delayed index
    Fmt->>Rec: Read components
    Rec-->>Fmt: Tracking ID and 25
    Fmt->>Fmt: Test guard: false
    Fmt->>Match: Resume after candidate
    Match-->>Fmt: Unguarded Delayed index
    Fmt->>Rec: Read components
    Rec-->>Fmt: Tracking ID and 25
    Fmt-->>App: Return minutes message
```

1. `Caller` calls `format` with a `Delayed` update whose `minutes` is `25`. `format` evaluates the selector once and retains that reference.
2. When this site needs linking, the JVM invokes `SwitchBootstraps.typeSwitch`. Concurrent first use can invoke the bootstrap more than once, but the JVM installs one call site for this instruction. Later executions reuse the installed site.
3. `format` asks `Type dispatch` for the first candidate. The target identifies the guarded `Delayed` label by its integer case index. It does not evaluate `minutes >= 60`.
4. `format` reads the `Delayed record` through its `trackingId()` and `minutes()` accessors. The returned values are the tracking ID and `25`. `format` evaluates the guard with those bindings, and the result is false.
5. `format` calls `Type dispatch` with a restart position after the failed candidate. It receives the index for the unguarded `Delayed` arm, rather than retrying the same guard.
6. `format` reads the `Delayed record` components for the new pattern. This arm has no guard, so it formats the shorter message and returns it to `Caller`.

The index is an intermediate result, not the business result. The emitted integer switch routes execution to the candidate code. There, the compiled code can cast to `Delayed`, call its accessors, store the bindings in local slots, and test the guard. You do not write the cast because the compiler generates it where it is warranted. The dispatch code does not turn a record into a map, and a pattern binding does not create another record. The string formatting is separate work performed by the selected arm.

All of this runs on the thread that called `format`. There is no worker pool, queue, or scheduled task for pattern matching. The just-in-time compiler, which translates frequently executed bytecode into machine code, may inline accessors or simplify parts of the dispatch. That is an optimization, not a source-level promise. In particular, do not assume matching an object against two record patterns gives you a single shared set of accessor calls.

The compiler also emits a failure path for an exhaustive switch that finds no match at run time. This matters with separate compilation: if a newer version of the sealed interface permits a new subtype but an older formatter is still deployed, that formatter has no code for the new arm. If it receives an instance of that subtype, the exhaustive switch can throw `java.lang.MatchException`. That is different from adding a subtype and recompiling all the source, where you get a compile error.

### See It Yourself

Save the model and formatter in `src/com/example/shipment/ShipmentUpdate.java` and `src/com/example/shipment/ShipmentMessages.java`. With a JDK 25 installation, compile them and use `javap`, the JDK’s class-file disassembler:

```bash
javac --release 25 -d out \
  src/com/example/shipment/ShipmentUpdate.java \
  src/com/example/shipment/ShipmentMessages.java

javap -classpath out -c -p -v com.example.shipment.ShipmentMessages
```

In the `format` disassembly, locate the `invokedynamic` instruction, the integer switch that follows dispatch, and the calls to the record accessors. In `BootstrapMethods`, look for `java/lang/runtime/SwitchBootstraps.typeSwitch`. Follow the false branch of the 60-minute comparison: it returns to dispatch with a later restart position. Read the instructions as evidence of what this compiler emitted for this example, not as a bytecode template required by the Java language.

**Key points**
- `javac` checks coverage, dominance, and binding scope before the class runs.
- The linked type dispatcher chooses a candidate index; the compiled arm extracts components and tests the guard.
- A false guard resumes dispatch on the same selector; it neither falls through into the next body nor reevaluates the selector.
- Separate compilation can turn a missing case into `MatchException` at run time.

## Keep Guards Cheap and Handle Absence Explicitly

A guard belongs to the decision, not to an action you need to happen exactly once. In the next example, `IntPredicate` is a JDK interface for a function that accepts an `int` and returns a boolean. The bad version accepts a predicate named `remoteEligibility`: in the service, calling it would involve a network request. The good version takes a boolean that the caller has already obtained, keeping the formatter’s branch selection local and predictable.

```java
package com.example.shipment;

import java.util.function.IntPredicate;

import com.example.shipment.ShipmentUpdate.Delayed;

public final class DelayRouting {

    public String chooseWithRemoteGuard(ShipmentUpdate update, IntPredicate remoteEligibility) {
        return switch (update) {
            case null -> "no-update";
            case Delayed(var trackingId, var minutes) when remoteEligibility.test(minutes) ->
                    "notify:" + trackingId; // A candidate can wait on the network.
            default -> "skip";
        };
    }

    public String chooseWithKnownEligibility(ShipmentUpdate update, boolean eligible) {
        return switch (update) {
            case null -> "no-update";
            case Delayed delayed when eligible -> "notify:" + delayed.trackingId();
            default -> "skip";
        };
    }
}
```

The `default` in `DelayRouting` is deliberate: its contract is to notify for an eligible delay and skip everything else. `ShipmentMessages` has a different contract: every event type needs a specific customer message. Whether to write `default` depends on which of those promises you are making.

```mermaid
flowchart TD
    Null["Is the update null?"] -->|Yes| Missing["Return no-update"]
    Null -->|No| Match["Match Delayed"]
    Match -->|Yes| Guard["Read known eligibility"]
    Match -->|No| Skip["Return skip via default"]
    Guard -->|True| Notify["Build notification route"]
    Guard -->|False| Skip
```

1. A null selector takes `case null` and returns `no-update`.
2. For a non-null selector, `Match Delayed` tests and binds the record. A non-delay takes `default` and returns `skip`.
3. If the pattern matches, `Read known eligibility` checks the supplied boolean without starting a network call.
4. When the boolean is true, `Build notification route` reads the tracking ID and returns the `notify:` route. It does not send the notification.
5. When the boolean is false, the guarded label is not selected, so `default` returns `skip`.

Moving a network call out of a guard does not make it cheaper. It gives the caller an explicit place to decide whether the lookup is needed, apply a timeout, and choose what to do when the lookup fails. Do not turn a conditional lookup into an unconditional one just to pass a boolean. Under load, a slow lookup keeps a request and its resources in use longer; if more requests arrive than the dependency can handle, they can accumulate waiting for connections or responses. Keeping the guard local makes that dependency and its failure policy visible in the calling code.

Null needs a separate decision. Exhaustiveness over the sealed types does not make a null selector safe. Without `case null`, a null selector throws `NullPointerException` even if the switch has an ordinary `default`. Choose `case null` when absence is part of the contract. If absence means the caller broke the contract, reject it explicitly at the boundary. These examples make that distinction without changing the handling of a real `Delayed` update:

```java
package com.example.shipment;

import java.util.Objects;

import com.example.shipment.ShipmentUpdate.Delayed;

public final class DelayLabels {

    public String labelWithMisleadingFallback(ShipmentUpdate update) {
        return switch (update) {
            case Delayed delayed -> "delayed";
            default -> "not-delayed"; // Does not handle a null selector.
        };
    }

    public String labelWhenAbsenceIsExpected(ShipmentUpdate update) {
        return switch (update) {
            case null -> "missing";
            case Delayed delayed -> "delayed";
            default -> "not-delayed";
        };
    }

    public String labelWhenUpdateIsRequired(ShipmentUpdate update) {
        Objects.requireNonNull(update, "shipment update is required");
        return labelWhenAbsenceIsExpected(update);
    }
}
```

A non-null record can still have a null component. `PickedUp(var trackingId, var depot)` can bind `depot` to `null`; the inferred component pattern does not validate it. If your domain requires a depot name, enforce that invariant when the record is constructed. Otherwise, the formatter can happily produce a message ending in `picked up at null`. Checking the shape of the input and deciding which values are valid are different jobs.

**Key points**
- Keep guards cheap and free of side effects; put network calls and their failure policy in ordinary control flow.
- `default` handles other non-null values, not a null selector.
- Validate required record components at construction rather than relying on deconstruction to reject them.

## What Pattern Matching and Switch Expressions Are NOT

These features simplify a decision you already need to make. They do not decide where that decision belongs. Before writing a switch, ask whether you own the alternatives, whether their fields are already valid, and whether the branch needs to calculate a value or perform work outside the application.

```mermaid
flowchart TD
    Question["What changes independently?"] -->|New implementations| Behavior["Interface behavior"]
    Question -->|Input rules| Validate["Boundary validation"]
    Question -->|Result for known cases| Decide["Local switch expression"]
    Question -->|External actions| Action["Explicit operation"]
```

1. `What changes independently?` asks which part of the design needs to evolve without edits elsewhere.
2. For `New implementations`, `Interface behavior` puts the operation on the interface so implementations can supply the behavior instead of depending on a central list of types.
3. For `Input rules`, `Boundary validation` checks values as they enter the application or as the domain object is constructed.
4. For `Result for known cases`, `Local switch expression` keeps a decision such as shipment message formatting in one place and checks its coverage.
5. For `External actions`, `Explicit operation` keeps work such as sending a notification separate from choosing its route, with its own failure handling.

### Not a replacement for polymorphism

Polymorphism lets a caller invoke an interface method and lets the receiving implementation supply the behavior. This is useful when another team or a plugin can add implementations without editing your code. By contrast, the shipment formatter is a good local switch because the service owns all the update types and message formatting is one operation over them.

If each new type forces five unrelated switches to change, review where the behavior lives. Moving the operation onto the interface may be better when that behavior belongs to the implementation itself. But adding presentation methods to every domain record merely to avoid one formatter switch would couple the domain model to customer-facing copy.

### Not an input validator

Matching `Delayed(var trackingId, var minutes)` tells you that you have a `Delayed` record and gives you its values. It does not tell you that the tracking ID is present or that the delay is non-negative. A guard such as `minutes >= 60` sorts values into branches; by itself it does not reject invalid values. In the shipment formatter, a negative delay would take the shorter-message branch.

Validate once where the input becomes a domain object. If some legacy inputs cannot yet meet that contract, make the invalid-input outcome explicit at the boundary instead of quietly counting on a formatting guard to catch it.

### Not a guarantee of constant-time dispatch

A switch expression lets you read a decision as a list of alternatives. It does not promise that every selector finds its result in the same amount of time. A pattern switch can inspect candidate types, read record components, and test multiple guards before it finds an arm. It is not equivalent to indexing an array with an integer.

Pick a switch for clear coverage, not for an assumed speedup over `if`. If this code shows up in a CPU profile, examine what each arm actually does. String creation, custom record accessors, and guards that perform extra work are separate costs from type selection. Measure the decision with representative inputs before reorganizing it for speed.

**Key points**
- Use interface methods when implementations should own behavior and evolve independently.
- Use validation to enforce domain rules; use patterns to recognize and extract values.
- Treat coverage and readability as the reasons to choose a pattern switch, not an assumed performance gain.

## Putting It All Together

The design now has three clear jobs: `ShipmentUpdate` describes the supported variants, `ShipmentMessages` turns one update into one message, and the code that sends or displays the message owns any external work. The formatter’s behavior is small enough to verify without starting the service or connecting to a database.

Start with the branches customers can observe. In particular, test 59 and 60 minutes as a pair: the 59-minute input selects the unguarded delay case after the guard fails, and the 60-minute input selects the hours-and-minutes arm. Test `null` separately from the valid concrete types. The compiler can prove that `Delivered` has a case; it cannot prove the case uses the recipient rather than the depot or prints the wording you intended.

```mermaid
flowchart TD
    Case["Choose an input and expected message"] --> Format["Call ShipmentMessages.format"]
    Format --> Compare["Compare exact text"]
    Compare -->|Matches| Next["More inputs?"]
    Compare -->|Differs| Fail["Report expected and actual"]
    Next -->|Yes| Case
    Next -->|No| Done["All checks pass"]
```

1. `Choose an input and expected message` defines one example of the service contract, such as a delay of exactly 60 minutes.
2. `Call ShipmentMessages.format` runs the actual formatter for that input without invoking any notification sender.
3. `Compare exact text` checks the returned string, including the selected units and the component values.
4. If the text matches, repeat for the next input if there is one. After the last match, all checks pass.
5. If the text differs, `Report expected and actual` fails with both values so you can identify the wrong branch or formatting change.

The following Java program throws on a mismatch. It does not use the Java `assert` statement, so you do not need an assertion-enabling JVM flag.

```java
package com.example.shipment;

import com.example.shipment.ShipmentUpdate.Delayed;
import com.example.shipment.ShipmentUpdate.Delivered;
import com.example.shipment.ShipmentUpdate.PickedUp;

public final class ShipmentMessagesCheck {

    public static void main(String[] arguments) {
        ShipmentMessages messages = new ShipmentMessages();

        expect("PK-104 picked up at North Depot",
                messages.format(new PickedUp("PK-104", "North Depot")));
        expect("PK-104 delayed 59 min",
                messages.format(new Delayed("PK-104", 59)));
        expect("PK-104 delayed 1 h 0 min",
                messages.format(new Delayed("PK-104", 60)));
        expect("PK-104 delayed 1 h 25 min",
                messages.format(new Delayed("PK-104", 85)));
        expect("PK-104 delivered to Sam",
                messages.format(new Delivered("PK-104", "Sam")));
        expect("No shipment update", messages.format(null));
    }

    private static void expect(String expected, String actual) {
        if (!expected.equals(actual)) {
            throw new AssertionError("Expected: " + expected + ", actual: " + actual);
        }
    }
}
```

Save the check as `src/com/example/shipment/ShipmentMessagesCheck.java` and compile it alongside the model and formatter:

```bash
javac --release 25 -d out \
  src/com/example/shipment/ShipmentUpdate.java \
  src/com/example/shipment/ShipmentMessages.java \
  src/com/example/shipment/ShipmentMessagesCheck.java

java -cp out com.example.shipment.ShipmentMessagesCheck
```

For a separate compile-time check, temporarily add a nested `Returned` record to `ShipmentUpdate` and include it in the `permits` clause. Recompile with the same command, without adding a switch arm. `ShipmentMessages.format` no longer compiles because it has no case for that permitted type. The legacy formatter’s `default` would have accepted it without asking for a new message.

That is the useful split: compilation tells you whether you covered the alternatives, while the executable checks tell you whether your choices are correct. Keep the switch exhaustive where you own the model, explicit about absence, and small enough that the cost and behavior of each branch are visible.

**Key points**
- Use the compiler to catch missing variants and executable checks to verify what each variant produces.
- Check both sides of each important guard threshold and the null contract.
- Recompile consumers when a sealed model changes; an older binary does not gain a new case automatically.
