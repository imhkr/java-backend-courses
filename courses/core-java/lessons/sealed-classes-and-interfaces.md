# Sealed Classes and Interfaces

A checkout service used to return `true` when a card payment succeeded and `false` when it did not. The caller knew what to do with `true`: confirm the order. For `false`, it asked the customer to try another card.

Then the payment provider timed out after receiving a charge request. The checkout service returned `false` because it had no approval to report. But the provider had approved the charge. When the customer tried another card, the same order could be charged twice.

The team replaced the boolean with three named outcomes: `Approved`, `Declined`, and `Unavailable`. `Unavailable` meant the service could not establish what happened. Instead of asking for another card, checkout could look up the original attempt.

That fixed the immediate bug. The next question was how to keep a new outcome from silently inheriting the wrong behavior. An ordinary interface lets other code add implementations, so a caller cannot assume the three known outcomes are the whole set.

**A sealed class or interface restricts which types may directly extend or implement it, letting you define the top-level alternatives in a type hierarchy.**

## Why Close a Type Hierarchy?

A *type hierarchy* is a group of types connected by inheritance or interface implementation. The *root* is the type callers work with, such as `PaymentOutcome`. A *direct subtype* has the root as an immediate supertype. In this example, each direct subtype names `PaymentOutcome` in its `implements` clause. If a type instead extends one of those direct subtypes, it is an *indirect subtype* of the root. That distinction matters: sealing a root controls its direct relationships, not every descendant automatically.

Start with what the caller needs to decide, not with a list of every response the payment provider can send. The *payment adapter* is the code that translates provider-specific responses and failures into terms the checkout application understands. Five provider codes might mean a definitive decline. A timeout and a dropped connection might both mean the decision is still unknown. Each group gets one outcome if checkout should do the same thing for every member.

```mermaid
flowchart TD
    Input["Provider response or failure"] --> Adapter["Payment adapter"]
    Adapter --> Approved["Approved"]
    Adapter --> Declined["Declined"]
    Adapter --> Unavailable["Unavailable"]
    Approved --> Confirm["Confirm the order"]
    Declined --> Ask["Ask for another payment method"]
    Unavailable --> Check["Check the original attempt"]
```
1. `Provider response or failure` reaches the `Payment adapter`, which interprets it using the provider's contract rather than passing raw provider codes to checkout.
2. If the provider confirms authorization, the `Payment adapter` creates `Approved`. Checkout can then `Confirm the order` using the authorization reference.
3. If the provider definitively refuses the payment, the `Payment adapter` creates `Declined`. Checkout can `Ask for another payment method` because this attempt was refused.
4. If there is not enough evidence to decide, the `Payment adapter` creates `Unavailable`. Checkout should `Check the original attempt`, because a missing response is not proof of a failed charge.

A boolean cannot carry these distinctions. An enum, a fixed set of named values, can carry the three names. It is a good choice if the names are all you need. Here, each outcome also needs different data: an authorization ID, a decline reason, or the ID used to look up an uncertain attempt. Putting all three fields in one object alongside an enum leaves it to callers to remember which fields belong to which value.

With separate types, `Approved` has an `authorizationId()` method and `Unavailable` has an `attemptId()` method. Code that handles an `Unavailable` cannot accidentally ask it for an approval ID. Sealing adds a rule that separate types alone do not give you: the owner of `PaymentOutcome` controls which alternatives callers must consider.

That ownership is the trade-off. If other teams are supposed to invent new checkout outcomes independently, closing the root puts a coordination requirement where you wanted an extension point. If other teams only need to integrate new providers, keep the provider adapter extensible and have each adapter translate into the same checkout outcomes.

**Key points**
- Model outcomes around the decisions callers must make, not the codes a provider sends.
- Use distinct types when the alternatives carry different data.
- Seal the root when one owner should control its direct alternatives.

## Model the Outcomes in Java

Declare the root with `sealed` and name the allowed direct subtypes in a `permits` clause. A *record* is a Java type that declares its data components in its header; Java supplies accessors and other standard members. Records are implicitly `final`, so nobody can subclass one to create a more specific kind of approval or decline.

Save this source as `src/com/example/checkout/PaymentOutcome.java`.

```java
package com.example.checkout;

public sealed interface PaymentOutcome
        permits PaymentOutcome.Approved, PaymentOutcome.Declined, PaymentOutcome.Unavailable {

    record Approved(String authorizationId) implements PaymentOutcome {}

    record Declined(String reasonCode) implements PaymentOutcome {}

    record Unavailable(String attemptId) implements PaymentOutcome {}
}
```

```mermaid
flowchart TD
    Root["PaymentOutcome"] --> Approved["Approved"]
    Root --> Declined["Declined"]
    Root --> Unavailable["Unavailable"]
```
1. `PaymentOutcome` is the root. Its `permits` clause names the three types that may implement it directly.
2. `Approved` directly implements `PaymentOutcome` and carries an authorization ID. As a record, it cannot have subclasses.
3. `Declined` directly implements `PaymentOutcome` and carries a reason code. It also ends its branch.
4. `Unavailable` directly implements `PaymentOutcome` and carries the attempt ID. It ends its branch too, so there is no open path for another outcome type.

The declarations are nested to keep this small contract together. Nesting is not a sealing requirement. If all the permitted direct subtypes are declared in the same source file as the root, Java can infer the `permits` list. It does not search other files for possible implementations. Here the explicit list makes the alternatives visible in one place.

If you compile on the classpath, the types are in an *unnamed module*, and the permitted direct subtypes must be in the same package as the root. In a *named module*, the permitted types must be in the same module but may be in different packages. These rules keep the root and its immediate alternatives under the same ownership boundary. They do not replace ordinary access rules: if consumers need to name the alternatives individually, make those types accessible to them.

Now write the policy that consumes the outcomes. A *type pattern* in a `case` tests the value's type and gives you a variable of that type when it matches. An *exhaustive* switch covers all the values the compiler requires it to cover. For the non-null outcomes in this example, naming all three record types is enough; no catch-all `default` is needed.

Save this source as `src/com/example/checkout/CheckoutReply.java`. The reply is an internal application instruction, not an HTTP response.

```java
package com.example.checkout;

public record CheckoutReply(Action action, String reference) {

    public enum Action {
        CONFIRM_ORDER,
        ASK_FOR_ANOTHER_METHOD,
        CHECK_PAYMENT_STATUS
    }

    public static CheckoutReply from(PaymentOutcome outcome) {
        return switch (outcome) {
            case PaymentOutcome.Approved approved ->
                    new CheckoutReply(Action.CONFIRM_ORDER, approved.authorizationId());
            case PaymentOutcome.Declined declined ->
                    new CheckoutReply(Action.ASK_FOR_ANOTHER_METHOD, declined.reasonCode());
            case PaymentOutcome.Unavailable unavailable ->
                    new CheckoutReply(Action.CHECK_PAYMENT_STATUS, unavailable.attemptId()); // Keep the original attempt.
        };
    }
}
```

Each case chooses both an action and the reference needed to carry it out. `Unavailable` keeps the attempt ID rather than substituting a decline reason. Passing `null` is a different error: this switch has no `case null`, so it throws `NullPointerException`. The adapter should supply an actual outcome when a payment is uncertain; `null` does not tell checkout which attempt to check.

**Key points**
- `permits` lists direct subtypes, not every descendant.
- Records are implicitly final and make useful terminal alternatives.
- Omit `default` when a new alternative should force a new decision in this switch.
- Decide what `null` means separately from the business outcomes.

## Under the Hood

Sealing and switching enforce different things. Sealing answers whether a class may implement `PaymentOutcome` directly. The switch answers which instruction to execute for an object the application already has. The Java compiler checks both in source. At runtime, the Java Virtual Machine (JVM) enforces the subtype rule when it defines a class and executes the compiled switch when checkout needs a reply.

```mermaid
sequenceDiagram
    participant C as javac
    participant F as Class files
    participant V as JVM
    participant B as Bootstrap
    participant T as Request thread
    C->>F: Write permits and switch bytecode
    V->>F: Read root and subtype metadata
    V->>V: Check the direct subtype
    T->>V: Execute switch on Declined
    V->>B: Invoke typeSwitch with the case labels
    B-->>V: Return a CallSite holding the dispatch target
    V->>V: Bind the CallSite to the invokedynamic instruction
    V->>V: Select and execute case 1
    V-->>T: Return the checkout reply
```
1. `javac` writes the permitted subtype list and the switch instructions to `Class files`. It first checks that the subtype declarations are legal and that `CheckoutReply.from` covers every permitted outcome in this hierarchy.
2. The `JVM` reads metadata from `Class files` when it needs to define `PaymentOutcome` and `Declined`. A compiled interface names its permitted implementations; a compiled record names the interfaces it implements.
3. The `JVM` checks the direct subtype relationship. `Declined` is allowed to implement `PaymentOutcome`, so this check succeeds. It would fail for an unauthorized direct implementation.
4. The `Request thread` executes `CheckoutReply.from` with a `Declined` object. It has a value to classify, not a provider response to interpret.
5. To link the dynamic switch instruction, the `JVM` invokes the `typeSwitch` bootstrap method, supplying the case labels recorded by the compiler.
6. `Bootstrap` returns a `CallSite` holding the dispatch target. The `JVM` binds it to the `invokedynamic` instruction, so later executions can use the target without linking the instruction again.
7. The `JVM` executes the target, which selects case index `1` for `Declined`, the second case. The compiled case body reads `reasonCode()` and constructs the reply.
8. The `JVM` returns the reply to the `Request thread`. The diagram separates the thread from the runtime to show responsibilities; in this example, execution stays on the calling thread.

At compile time, `javac` examines both sides of the direct relationship. An implementation must name `PaymentOutcome`, and `PaymentOutcome` must allow that implementation. An ordinary permitted class must say whether its branch ends (`final`), is itself restricted (`sealed`), or is open again (`non-sealed`). The compiler already knows a record ends its branch. For the checkout switch, it starts from the selector's declared type, `PaymentOutcome`, and checks whether the case types cover its alternatives. It does not run the application to find out.

The compiler writes a `PermittedSubclasses` attribute into the root's class file. An *attribute* is a structured piece of class-file metadata. The entries refer to names through the *constant pool*, the part of the file that holds constants and symbolic references. There is no `ACC_SEALED` flag. The presence of the attribute records the restriction. `CheckoutReply.class`, in contrast, contains executable bytecode for the switch and a separate description of how its dynamic call should be linked.

When the JVM defines a direct subtype, it checks the relationship against the actual parent definition it has loaded. An unauthorized direct subtype fails with `IncompatibleClassChangeError`, a *linkage error*: separately supplied class definitions cannot be used together. This is not a checkout exception. It can happen even if the source compiled successfully against an older version of the parent that was not sealed. The list in the parent does not, by itself, require the JVM to create objects or initialize every listed type at startup. Depending on when the application needs a subtype, a bad relationship can surface during startup or later.

For this pattern switch, `javac` emits an `invokedynamic` instruction. That instruction calls a target linked at runtime rather than naming an ordinary method to invoke directly. Its bootstrap method is `java.lang.runtime.SwitchBootstraps.typeSwitch`. The linked target takes the selector value and a starting label index, which is zero for this example. For a non-null selector, it returns the index of the first matching label at or after the starting index, or the number of labels if none matches. The rest of the compiled method branches on that integer and executes the selected body. The class names used for these labels come from the switch itself; dispatch does not walk `PermittedSubclasses` on each request.

The source switch has no `default`, but the compiled method still needs a path for a non-null value that matches none of its cases. Java uses `MatchException` for that unexpected mismatch. The compiler's coverage check was correct for the hierarchy it saw. The mismatch can arise when an old switch runs against an updated hierarchy. No extra worker thread, startup registry, or per-request hierarchy discovery is involved in the normal checkout path.

### See It Yourself

With the lesson's Java sources saved under `src/com/example/checkout`, use a Java 25 JDK to compile and inspect them. `javap` reads class files and shows their structure without running the application.

```bash
mkdir -p out
javac --release 25 -d out src/com/example/checkout/*.java
javap -classpath out -v com.example.checkout.PaymentOutcome
javap -classpath out -v 'com.example.checkout.PaymentOutcome$Declined'
javap -classpath out -v com.example.checkout.CheckoutReply
```

Look for `PermittedSubclasses` in `PaymentOutcome`. In `Declined`, look for the implemented `PaymentOutcome` interface. These are the two declarations involved in the runtime subtype check. In `CheckoutReply`, look for `invokedynamic`, `SwitchBootstraps.typeSwitch` in `BootstrapMethods`, and the instruction that constructs `MatchException`. You can then put a debugger breakpoint in the `Declined` case body and run the demo at the end of the lesson to see which reply is created.

**Key points**
- `javac` checks the hierarchy and switch coverage against the types it compiles with.
- The JVM enforces the direct subtype restriction from `PermittedSubclasses`.
- The switch dispatches using its compiled labels, not a runtime scan of the sealed hierarchy.
- `IncompatibleClassChangeError` and `MatchException` identify different failures.

## Evolve the Hierarchy Without Surprises

The most tempting shortcut is to keep a catch-all case after moving to sealed outcomes. This version compiles, and it produces the right result for approvals and known declines. It slips precisely where the original boolean slipped: an uncertain result is treated as a refusal.

Save this intentionally wrong policy as `src/com/example/checkout/LegacyCheckoutReply.java`.

```java
package com.example.checkout;

public final class LegacyCheckoutReply {

    private LegacyCheckoutReply() {}

    public static CheckoutReply from(PaymentOutcome outcome) {
        return switch (outcome) {
            case PaymentOutcome.Approved approved ->
                    new CheckoutReply(CheckoutReply.Action.CONFIRM_ORDER, approved.authorizationId());
            case PaymentOutcome.Declined declined ->
                    new CheckoutReply(CheckoutReply.Action.ASK_FOR_ANOTHER_METHOD, declined.reasonCode());
            default ->
                    new CheckoutReply(CheckoutReply.Action.ASK_FOR_ANOTHER_METHOD, "unspecified"); // Misclassifies Unavailable.
        };
    }
}
```

Use the explicit `Unavailable` case in `CheckoutReply` instead. During a provider incident, many requests may return without a definitive answer at once. If the application tells every affected customer to submit another card, it can turn an upstream timeout into duplicate charges and support work. Checking the original attempt keeps the two decisions separate. If your provider supports an *idempotency key*, a stable identifier it uses to recognize repeated submissions of one operation, preserve that key when retrying under the provider's documented rules. Sealing does not make a retry safe.

Now suppose the team adds `ReviewRequired` as a fourth direct subtype. It means checkout must wait for a manual review. The new subtype and updated `PaymentOutcome` definition agree, but not every consumer may be running code that knows about the new case.

```mermaid
flowchart TD
    Change["Add ReviewRequired"] --> Rebuild["Recompile CheckoutReply"]
    Change --> Old["Keep old CheckoutReply"]
    Rebuild --> Missing["Compiler reports a non-exhaustive switch"]
    Missing --> Explicit["Add an explicit review case"]
    Old --> Value["ReviewRequired reaches the switch"]
    Value --> Failure["MatchException"]
```
1. `Add ReviewRequired` changes the permitted list and introduces a valid fourth outcome. An application can either rebuild the consumer against that list or keep running its old compiled consumer.
2. `Recompile CheckoutReply` checks the existing cases against the new list. The compiler reports a non-exhaustive switch because none of the three type patterns matches `ReviewRequired`.
3. `Add an explicit review case` makes the switch exhaustive again and gives the new outcome its own policy.
4. `Keep old CheckoutReply` leaves the three old labels in place. The application may load the updated root and subtype successfully because their inheritance relationship is allowed.
5. If `ReviewRequired reaches the switch`, none of the old labels matches. `MatchException` is the result, not a decline and not a class-loading rejection.

This is the difference between rebuilding source and running an existing binary, meaning an already compiled class file. The rebuild gives you feedback before deployment. A mixed set of binaries can delay the failure until the first new value appears. The `LegacyCheckoutReply` catch-all avoids that exception, but only by doing the wrong thing without an alert from the compiler.

Ship the hierarchy and in-process consumers from a consistent build where possible. If separate services exchange these outcomes, update the readers before enabling writers to send the new kind. Verify the rollout with an input that actually exercises the new outcome; ordinary approvals do not prove that the new path is safe. Plan rollback too: an older reader cannot safely return while it may still receive values it cannot interpret.

Treat `MatchException` on this path as a fault to investigate, not as a business outcome to convert into `Declined`. Separately, be wary of sealing an existing public interface. If customers already ship direct implementations, changing the root can make those implementations fail to load. Keep the interface open if independent implementation is part of its promise.

**Key points**
- A catch-all can hide missing decisions even when the program compiles.
- Rebuild consumers when you add a direct alternative and test the new path.
- In a staged rollout, update readers before writers emit unfamiliar values.
- Sealing an existing extension interface can break already compiled implementations.

## What Sealing Is NOT

### Not a guarantee of immutability

An immutable object cannot change its observable state after construction. Sealing imposes no such rule. It says which types may inherit, not what their fields can contain or whether their methods can change state. The checkout records happen to carry strings, which are immutable. If a different record carried a mutable list, making that record final would not make the list immutable.

Use `final` when what you want is to prevent all subclassing of a class. Use `sealed` when you want to allow some direct subclasses. Use `abstract` on a root class when the root itself should not be instantiated. These modifiers answer different questions: a sealed class does not become abstract merely because it has a permitted list.

### Not a list of every runtime class

An interface is enough for `PaymentOutcome`, where the alternatives do not need common instance state. A sealed class is useful when each subtype should share state or constructor checks. The following example represents *payment events*: facts recorded about a payment. Every event needs a payment ID, but the application wants provider adapters to define their own notices under one known branch.

Save this source as `src/com/example/checkout/PaymentEvent.java`.

```java
package com.example.checkout;

import java.util.Objects;

public abstract sealed class PaymentEvent
        permits PaymentEvent.Captured, PaymentEvent.Failure, PaymentEvent.ProviderEvent {

    private final String paymentId;

    protected PaymentEvent(String paymentId) {
        this.paymentId = Objects.requireNonNull(paymentId, "paymentId");
    }

    public final String paymentId() {
        return paymentId;
    }

    public static final class Captured extends PaymentEvent {
        public Captured(String paymentId) {
            super(paymentId);
        }
    }

    public static abstract sealed class Failure extends PaymentEvent
            permits PaymentEvent.TimedOut {

        protected Failure(String paymentId) {
            super(paymentId);
        }
    }

    public static final class TimedOut extends Failure {
        public TimedOut(String paymentId) {
            super(paymentId);
        }
    }

    public static abstract non-sealed class ProviderEvent extends PaymentEvent { // Open below this branch.
        protected ProviderEvent(String paymentId) {
            super(paymentId);
        }
    }
}
```

```mermaid
flowchart TD
    Event["PaymentEvent"] --> Captured["Captured"]
    Event --> Failure["Failure"]
    Event --> Provider["ProviderEvent"]
    Failure --> TimedOut["TimedOut"]
    Provider --> Notice["PartnerNotice"]
```
1. `PaymentEvent` owns the shared payment ID check and permits three direct subclasses: `Captured`, `Failure`, and `ProviderEvent`.
2. `Captured` is final. That branch stops there.
3. `Failure` is sealed. Its own list permits `TimedOut`, which is final. `TimedOut` is an indirect subtype of `PaymentEvent`, so it does not appear in the root's list.
4. `ProviderEvent` is non-sealed. `PartnerNotice` can extend it without appearing in the root's list or getting its own entry in a permits clause. Other provider notices can do the same, subject to normal access and inheritance rules.

A consumer can still write an exhaustive switch. This switch covers the open branch with a `ProviderEvent` pattern. A case for just one provider notice would leave other possible descendants uncovered. Here, routing means choosing where an event should be sent. Provider-specific notices all go to the same audit destination.

Save this source as `src/com/example/checkout/EventRouting.java`.

```java
package com.example.checkout;

public final class EventRouting {

    private EventRouting() {}

    public static String destination(PaymentEvent event) {
        return switch (event) {
            case PaymentEvent.Captured captured -> "ledger";
            case PaymentEvent.Failure failure -> "operations";
            case PaymentEvent.ProviderEvent notice -> "provider-audit"; // Covers future provider notices too.
        };
    }

    public static final class PartnerNotice extends PaymentEvent.ProviderEvent {
        public PartnerNotice(String paymentId) {
            super(paymentId);
        }
    }
}
```

The `Failure` case also covers the whole branch, but for a different reason: operations wants all payment failures today and would want a future failure variant too. This is an intentional group decision. If you need different destinations for individual failures, write cases for those failure types instead. A switch that already covers `Failure` will not force you to revisit it when you add a permitted subtype under that branch.

### Not a wire contract

A *wire contract* defines what independent programs send and what receivers agree to accept. A Java `permits` list does not specify the text used to identify a payment outcome in a message, which fields are required, or what an older reader should do with a new outcome. A receiver running a different release may know nothing about `ReviewRequired`.

Define external outcome names and unknown-value behavior at the message boundary. For example, an unfamiliar value might stop automated checkout and go to manual investigation. Do not map it to `Declined` merely because the current reader cannot give it a Java type. Inside the service, translate validated inputs into the outcomes your application can handle.

**Key points**
- Sealing restricts inheritance; it does not make instances immutable.
- A non-sealed branch allows new descendants without opening the root itself.
- A case for a branch type deliberately covers its current and future descendants.
- Version external contracts independently of Java inheritance rules.

## Putting It All Together

Choose the type boundary by asking what should happen when someone adds an alternative. For checkout, you want a compiler error in decision code that needs to change. For provider notices, you want new descendants to work with the existing audit route. The same application can make both choices.

```mermaid
flowchart TD
    Need["Choose who owns new types"]
    Need -->|"Root owner controls all alternatives"| Closed["Seal and end the branches"]
    Need -->|"Extensions share one known category"| Branch["Seal with an open branch"]
    Need -->|"Extensions define direct alternatives"| Open["Keep the root open"]
```
1. `Choose who owns new types` asks whether adding a type is a coordinated contract change or an intended extension by another team.
2. If the `Root owner controls all alternatives`, `Seal and end the branches`. `PaymentOutcome` does this with three final record alternatives, and checkout handles each one explicitly.
3. If `Extensions share one known category`, `Seal with an open branch`. `PaymentEvent` allows more provider notices under `ProviderEvent` without adding another top-level routing category.
4. If `Extensions define direct alternatives`, `Keep the root open`. In that case, require callers to work with behavior promised by the interface rather than to enumerate every possible implementation.

The demo below checks the three checkout decisions and their references. It also checks that the old catch-all loses the original attempt ID and that the open event branch accepts a provider notice. Save it as `src/com/example/checkout/CheckoutDemo.java`.

```java
package com.example.checkout;

public final class CheckoutDemo {

    private CheckoutDemo() {}

    public static void main(String[] args) {
        var approved = new PaymentOutcome.Approved("auth-17");
        var declined = new PaymentOutcome.Declined("card-expired");
        var unavailable = new PaymentOutcome.Unavailable("attempt-42");

        check("approved",
                new CheckoutReply(CheckoutReply.Action.CONFIRM_ORDER, "auth-17"),
                CheckoutReply.from(approved));
        check("declined",
                new CheckoutReply(CheckoutReply.Action.ASK_FOR_ANOTHER_METHOD, "card-expired"),
                CheckoutReply.from(declined));
        check("unavailable",
                new CheckoutReply(CheckoutReply.Action.CHECK_PAYMENT_STATUS, "attempt-42"),
                CheckoutReply.from(unavailable));

        check("legacy fallback",
                new CheckoutReply(CheckoutReply.Action.ASK_FOR_ANOTHER_METHOD, "unspecified"),
                LegacyCheckoutReply.from(unavailable));
        check("provider notice", "provider-audit",
                EventRouting.destination(new EventRouting.PartnerNotice("pay-42")));

        System.out.println("Checkout checks passed");
    }

    private static void check(String name, Object expected, Object actual) {
        if (!expected.equals(actual)) {
            throw new AssertionError(name + ": expected " + expected + ", got " + actual);
        }
    }
}
```

```bash
mkdir -p out
javac --release 25 -d out src/com/example/checkout/*.java
java -cp out com.example.checkout.CheckoutDemo
```

The expected output is `Checkout checks passed`. The compiler checks that the new policy covers all three outcomes, but only the value checks verify that `Unavailable` keeps `attempt-42` and selects `CHECK_PAYMENT_STATUS`. Exhaustiveness answers “Did you handle it?” A test answers “Did you handle it correctly?”

**Key points**
- Seal types to express ownership of alternatives, not merely to shorten a switch.
- Make a new direct alternative trigger a deliberate review of the decisions it affects.
- Test the action and its data together; exhaustive coverage cannot verify either one's meaning.
