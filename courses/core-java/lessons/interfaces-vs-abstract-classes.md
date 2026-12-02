# Interfaces vs Abstract Classes

A checkout service sends a receipt after it records an order. The first version sends email, so the service takes an `EmailReceiptSender`. That works until the team adds text messages. Now the checkout code has to change even though its job is still the same: hand off a receipt.

The team gives checkout a type called `ReceiptSender`. That type says what sending a receipt means without saying how to deliver it. Checkout can now use email, text messages, or an in-memory implementation for a test without changing its own code.

Email and text messages still have something in common. Both need to format the order ID and the total before handing the message to a delivery service. The team wants to write that sequence once. But an in-memory sender has no delivery service and no reason to follow the same sequence.

The useful split is between what checkout can ask for and what some senders happen to share. Checkout depends on the first. Email and text messages can use the second without imposing it on every future sender.

**An interface defines what callers can ask an object to do, while an abstract class is a class you cannot construct directly that can give its subclasses shared state and behavior.**

## Start With the Caller

A *contract* is the set of operations a caller can use and the promises those operations make. A method signature includes the method name and parameter types and, for a generic method, its type parameters. The declared return type tells callers what result to expect but is not part of the signature. The business promise needs words too. For this lesson, `send` hands off a receipt to the chosen delivery mechanism; a normal return does not mean the customer has read it, or even that a provider has finished delivering it.

A *concrete class* is a non-abstract class. For an ordinary concrete class, you can create an instance by calling an accessible constructor with the required arguments. An *implementation* is the code that fulfills the contract. Several concrete classes can implement the same interface. A *subclass* is a class that extends another class; a *base class* is that other class viewed from the subclass. A class can extend only one direct superclass, but it can implement multiple interfaces.

```mermaid
flowchart LR
    A["CheckoutService"] -->|calls| B["ReceiptSender"]
    B -->|implemented through base class| C["EmailReceiptSender"]
    B -->|implemented through base class| D["SmsReceiptSender"]
    B -->|implemented directly| E["RecordingReceiptSender"]
```
1. `CheckoutService` calls `ReceiptSender`, so the checkout code needs to know only the receipt contract.
2. `EmailReceiptSender` fulfills `ReceiptSender` through a base class that formats receipts before handing them off.
3. `SmsReceiptSender` fulfills `ReceiptSender` through the same base class, but performs a different handoff.
4. `RecordingReceiptSender` implements `ReceiptSender` directly, so a test can inspect receipts without formatting or delivering them. The three outgoing arrows show alternatives, not three calls per receipt.

Put each public type in its own `.java` file under `src/main/java/com/example/receipts/`. The examples use only the JDK. `Receipt` is a record, a compact way to declare a data carrier. Here it stores the total in cents so the example can format an exact amount without floating-point arithmetic.

```java
package com.example.receipts;

import java.util.Objects;

public record Receipt(String orderId, long totalCents) {

    public Receipt {
        Objects.requireNonNull(orderId, "orderId");
        if (totalCents < 0) {
            throw new IllegalArgumentException("totalCents must not be negative");
        }
    }
}
```

Here is the contract. `void` means the method returns no value. A concrete class that implements this interface must provide a public implementation of `send` or inherit one. The bodyless method is implicitly `public abstract`: public so clients can call it, abstract because the interface leaves its implementation open.

```java
package com.example.receipts;

public interface ReceiptSender {

    void send(Receipt receipt);
}
```

`CheckoutService` receives its sender through *constructor injection*: the code that constructs the service passes in the object it should use. There is no framework involved. `afterOrderRecorded` represents the point where another part of the application has already placed the order; this class does not write to a database.

```java
package com.example.receipts;

import java.util.Objects;

public final class CheckoutService {

    private final ReceiptSender sender;

    public CheckoutService(ReceiptSender sender) {
        this.sender = Objects.requireNonNull(sender, "sender");
    }

    public void afterOrderRecorded(Receipt receipt) {
        sender.send(Objects.requireNonNull(receipt, "receipt"));
    }
}
```

Notice where the design saves work: the checkout call stays unchanged when the composition code selects a new sender. You still have to write and configure that sender. Also, if there is only one implementation and no caller needs to substitute it, a concrete class can be the simpler starting point. An interface earns its place when there is a meaningful contract to separate from the implementation, not when it merely repeats a class's public methods.

**Key points**
- Start with what the caller needs to ask for, not what the first implementation happens to do.
- A class can implement several interfaces but extend only one direct superclass.
- Constructor injection makes the choice of implementation explicit without moving that choice into checkout.

## Share a Workflow With an Abstract Class

Email and SMS need the same order of operations: check the receipt, format the message, then hand it off. An abstract class makes sense when those subclasses should inherit that sequence as a unit. It can have a constructor, private fields that belong to each object, concrete methods with bodies, and abstract methods that subclasses must supply.

A method reserved for one step of a shared sequence is often called a *hook*. Here, `deliver` is the hook. It is `protected`, so it is available to subclasses as well as code in the same package, but it is not part of the public `ReceiptSender` contract. `send` is `final`, which prevents subclasses from overriding it and bypassing the shared sequence. This arrangement is called a *template method*: one method owns the order of operations and delegates selected steps.

```mermaid
flowchart TD
    A["Receipt"] --> B["send"]
    B --> C["Check receipt"]
    C --> D["Format with channel"]
    D --> E["deliver"]
    E -->|email object| F["Email handoff"]
    E -->|SMS object| G["SMS handoff"]
```
1. `Receipt` carries the order ID and total into `send`.
2. `send` owns the shared sequence, so the subclasses do not each have to maintain it.
3. `Check receipt` rejects a null argument before formatting or handoff.
4. `Format with channel` adds the label stored in the sender object and renders the amount in dollars and cents.
5. `send` calls `deliver` with the formatted text. The JVM selects the override based on the receiver's runtime class.
6. `Email handoff` runs for an email object; `SMS handoff` runs for an SMS object. A single call takes one branch.

```java
package com.example.receipts;

import java.util.Locale;
import java.util.Objects;

public abstract class AbstractFormattedReceiptSender implements ReceiptSender {

    private final String channel;

    protected AbstractFormattedReceiptSender(String channel) {
        this.channel = Objects.requireNonNull(channel, "channel");
    }

    @Override
    public final void send(Receipt receipt) {
        Objects.requireNonNull(receipt, "receipt");
        var body = String.format(
                Locale.ROOT, "%s receipt %s: $%d.%02d",
                channel, receipt.orderId(),
                receipt.totalCents() / 100, receipt.totalCents() % 100);
        deliver(body); // Only the handoff varies by subclass.
    }

    protected abstract void deliver(String body);
}
```

The `channel` field is *instance state*: each sender object has its own value. The base constructor sets it, and the base class alone reads it. The explicit locale keeps this demonstration's numeric formatting predictable. Production receipts may need a real currency and a customer's locale; that requirement belongs in the model and formatter, not in a subclass override that silently changes what `send` promises.

Each concrete class supplies the channel and receives a handoff function through its constructor. `Consumer<String>` is a JDK interface for an operation that accepts one string and returns no result. Here, it lets the demo print or capture a message instead of requiring real provider credentials. The comments mark where the two delivery paths differ.

```java
package com.example.receipts;

import java.util.Objects;
import java.util.function.Consumer;

public final class EmailReceiptSender extends AbstractFormattedReceiptSender {

    private final Consumer<String> handoff;

    public EmailReceiptSender(Consumer<String> handoff) {
        super("Email");
        this.handoff = Objects.requireNonNull(handoff, "handoff");
    }

    @Override
    protected void deliver(String body) {
        handoff.accept("email -> " + body); // Email adapter entry point.
    }
}
```

```java
package com.example.receipts;

import java.util.Objects;
import java.util.function.Consumer;

public final class SmsReceiptSender extends AbstractFormattedReceiptSender {

    private final Consumer<String> handoff;

    public SmsReceiptSender(Consumer<String> handoff) {
        super("SMS");
        this.handoff = Objects.requireNonNull(handoff, "handoff");
    }

    @Override
    protected void deliver(String body) {
        handoff.accept("sms -> " + body); // SMS adapter entry point.
    }
}
```

The recording implementation has a different job: keep the receipt object so a test can inspect it. It uses the same caller contract but has no channel field or delivery hook. `List.copyOf` returns an unmodifiable snapshot, so a caller cannot add or remove entries from the recorder's internal list. This recorder is for a single-threaded test and is not a production history store.

```java
package com.example.receipts;

import java.util.ArrayList;
import java.util.List;
import java.util.Objects;

public final class RecordingReceiptSender implements ReceiptSender {

    private final List<Receipt> receipts = new ArrayList<>();

    @Override
    public void send(Receipt receipt) {
        receipts.add(Objects.requireNonNull(receipt, "receipt"));
    }

    public List<Receipt> recordedReceipts() {
        return List.copyOf(receipts);
    }
}
```

Use the base class when the shared algorithm is an invariant: a rule every member of that family should follow. If two implementations only happen to share formatting, give them a formatter instead. Passing an object in and calling it is *composition*. It reuses the formatting without making either sender a subclass or forcing both through the same workflow.

**Key points**
- An abstract class can initialize instance state and share a fixed sequence of operations.
- A `final` method prevents an override; a `protected abstract` hook leaves a named step open.
- Use composition when you want to share a helper but not a lifecycle or workflow.

## Under the Hood

Consider `sender.send(receipt)` in `CheckoutService`. The variable's *declared type* is `ReceiptSender`, while the *runtime class* of the object it refers to could be `EmailReceiptSender`. The Java compiler uses the declared type to check whether the call is legal. The Java Virtual Machine, or JVM, uses the actual object to select which implementation runs. Selecting a method this way is called *dynamic dispatch*.

```mermaid
sequenceDiagram
    participant App as App
    participant Check as Checkout
    participant Base as Base send
    participant Email as Email deliver
    participant Sink as Handoff
    App->>Check: afterOrderRecorded
    Check->>Base: invokeinterface send
    Base->>Email: invokevirtual deliver
    Email->>Sink: invokeinterface accept
    Sink-->>Email: return
    Email-->>Base: return
    Base-->>Check: return
    Check-->>App: return
```
1. `App` enters `Checkout` by calling `afterOrderRecorded` on an already constructed service.
2. `Checkout` checks the receipt and calls `send` using `invokeinterface`. For this email object, the selected implementation is `Base send`.
3. `Base send` validates and formats the receipt, then calls the hook using `invokevirtual`. The same object is the receiver, so the method body is `Email deliver`.
4. `Email deliver` adds the email prefix and calls `accept` using `invokeinterface`. `Handoff` is the configured consumer; in the demo, it prints the string.
5. `Handoff` returns to `Email deliver` after printing.
6. `Email deliver` returns to `Base send`. It has no more work to do.
7. `Base send` returns to `Checkout`. There is no separate result object because `send` returns `void`.
8. `Checkout` returns to `App`. If any step throws instead, these normal returns do not occur; the example does not catch the exception.

### What Exists Before the Call

At compile time, `javac` writes `.class` files. These contain *bytecode*, the JVM's instructions, and a *constant pool*, a table of entries that includes symbolic references to types and methods. `CheckoutService.class` refers to `ReceiptSender.send` with its method descriptor, which describes the parameter and return types. It does not encode a choice between email and SMS at that call site.

The JVM loads classes as needed and links them. Linking includes *verification*, which checks bytecode constraints, and *resolution*, which turns symbolic references into runtime references. Resolution can be deferred until a reference is used, so do not assume every method reference is resolved before `main` starts. Resolving the interface method reference identifies the method being requested; it does not pick an email implementation for every future call.

When the application evaluates `new EmailReceiptSender(...)`, it allocates one sender object. The constructor invokes the superclass constructor to initialize the object's private `channel` field declared by `AbstractFormattedReceiptSender`, then assigns the email class's `handoff` field. There is no separately allocated abstract-base object. The reference stored by `CheckoutService` points to that same email object even though the service declares the field as `ReceiptSender`.

### What Happens on the Calling Thread

The JVM execution model gives each method invocation a *frame*: local variables hold values such as `this` and the argument, and an *operand stack* holds values used by instructions. In checkout, the bytecode loads the sender reference and the receipt argument for `invokeinterface`. The sender is the *receiver*, the object on which `send` is called. If the receiver were null, the invocation would fail with `NullPointerException`; the constructor in this example rules that out for the stored sender.

For the email object, the JVM selects the public `send` inherited from `AbstractFormattedReceiptSender`. Its body still runs with the email object as `this`. When that body invokes `deliver`, `javac` emits `invokevirtual` for the ordinary virtual call to the overridable class method on `this`. The selected body is `EmailReceiptSender.deliver`. A recording object takes a shorter route: the original `invokeinterface` selects `RecordingReceiptSender.send`, and the formatter never runs.

Neither call instruction starts a thread. In the demo, formatting and printing happen on the thread that called checkout. A handoff implementation could enqueue work for another thread, but that would be an explicit choice in that implementation, with different delivery and failure semantics.

The JVM specification defines method selection, not a mandatory table layout for implementing it. A runtime can optimize a frequently executed call when it learns which receiver classes occur there. For example, a *just-in-time compiler* can translate hot bytecode into machine code and inline a target, meaning it puts the target's code at the call site. That can change the machine-level call sequence, not the behavior you observe. The bytecode is therefore useful for understanding dispatch, not for predicting the cost of a provider call.

### See It Yourself

The demo wires three implementations into the same checkout class. `System.out::println` is a method reference: in this context it supplies the one-string operation required by `Consumer<String>`. The last three lines check that the direct implementation received the original receipt data.

```java
package com.example.receipts;

import java.util.List;

public final class ReceiptDemo {

    public static void main(String[] args) {
        var receipt = new Receipt("O-104", 1299);

        new CheckoutService(new EmailReceiptSender(System.out::println))
                .afterOrderRecorded(receipt);
        new CheckoutService(new SmsReceiptSender(System.out::println))
                .afterOrderRecorded(receipt);

        var recorder = new RecordingReceiptSender();
        new CheckoutService(recorder).afterOrderRecorded(receipt);
        if (!recorder.recordedReceipts().equals(List.of(receipt))) {
            throw new AssertionError("Expected the recorded receipt");
        }
    }
}
```

From the project directory, compile the lesson files with JDK 25, disassemble checkout and the base class, then run the demo. `javap -c` prints bytecode instructions. Look for `invokeinterface` in `afterOrderRecorded` and `invokevirtual` for `deliver` in `send`. If you prefer a debugger, set a breakpoint in `AbstractFormattedReceiptSender.send` and inspect `this.getClass().getSimpleName()`. The first two hits show different class names; the recording call never hits that breakpoint.

```bash
mkdir -p out
javac --release 25 -d out src/main/java/com/example/receipts/*.java
javap -classpath out -c com.example.receipts.CheckoutService
javap -classpath out -c com.example.receipts.AbstractFormattedReceiptSender
java -cp out com.example.receipts.ReceiptDemo
```

The demo prints these two lines. The recorder is intentionally silent.

```text
email -> Email receipt O-104: $12.99
sms -> SMS receipt O-104: $12.99
```

**Key points**
- The declared type determines which calls compile; the actual receiver determines the selected method body.
- An inherited method runs on the same object as its subclass hook, not on a separate base object.
- `javap -c` exposes bytecode call sites; a debugger exposes the receiver that actually reaches them.

## Where the Design Breaks in Production

A base class is a dependency for every one of its subclasses. A change to `send` changes everyone who inherits it. If the team adds a second `deliver` call to handle a timeout, the first attempt might already have reached the provider. Repeating the call can send a duplicate. An operation is *idempotent* if repeating the same logical request has the same effect as doing it once. An interface or base class does not make a provider handoff idempotent. Do not put retries in the shared method until you know how each provider identifies duplicate requests and which failures leave the outcome unknown.

Another boundary is *latency*: how long the caller waits. With the synchronous path shown here, a slow provider keeps the calling thread waiting. Under load, a pool of available request threads can fill with requests that are waiting instead of making progress. If you move delivery to a queue, make the new contract say whether success means “accepted by the queue” or “accepted by the provider.” Put a limit on queued work and decide how to report rejection. Otherwise you can trade a thread backlog for an ever-growing queue and still have no useful answer for checkout.

The most immediate subclass failure is simpler: a superclass constructor can call an overridable method before the subclass initializes its fields. An object is allocated with default field values first; for a reference field, that value is `null`. Calling a hook during construction does not suspend dynamic dispatch. The subclass implementation still runs, even though the assignment it depends on has not happened yet.

```mermaid
flowchart TD
    A["Allocate sender"] --> B["Run base constructor"]
    B -->|wrong path| C["Call subclass hook"]
    C --> D["Handoff still null"]
    B -->|right path| E["Initialize base fields only"]
    E --> F["Assign subclass handoff"]
    F --> G["Call send after construction"]
```
1. `Allocate sender` creates the object with default field values, including a null handoff reference.
2. `Run base constructor` begins before the subclass constructor body assigns its handoff.
3. On the wrong path, `Call subclass hook` chooses the subclass method on the partially initialized object.
4. `Handoff still null` explains why using that field throws before construction can finish.
5. On the right path, `Initialize base fields only` finishes the base constructor without calling subclass behavior.
6. `Assign subclass handoff` lets the subclass complete its own initialization.
7. `Call send after construction` reaches the hook only once the receiver is ready.

The following class compiles, but constructing `EarlyHandoffReceiptSender` with a non-null handoff throws `NullPointerException`. The call to `deliver` runs before the subclass assignment, so the handoff itself never sees `"Sender ready"`.

```java
package com.example.receipts;

abstract class EarlyHookReceiptSender implements ReceiptSender {

    protected EarlyHookReceiptSender() {
        deliver("Sender ready"); // Wrong: calls into a partially initialized subclass.
    }

    @Override
    public final void send(Receipt receipt) {
        deliver(receipt.orderId());
    }

    protected abstract void deliver(String body);
}
```

```java
package com.example.receipts;

import java.util.Objects;
import java.util.function.Consumer;

public final class EarlyHandoffReceiptSender extends EarlyHookReceiptSender {

    private final Consumer<String> handoff;

    public EarlyHandoffReceiptSender(Consumer<String> handoff) {
        super();
        this.handoff = Objects.requireNonNull(handoff, "handoff");
    }

    @Override
    protected void deliver(String body) {
        handoff.accept(body);
    }
}
```

The right version is the earlier `EmailReceiptSender`: the base constructor stores `channel`, and the subclass constructor stores `handoff`. The caller performs any work explicitly after construction. If a provider really needs registration before use, make registration a named operation during application setup, where failure can be reported separately from object construction.

Also distinguish a final field from a thread-safe object. A `final` field cannot be reassigned after initialization, but the object it refers to can still have mutable state. `RecordingReceiptSender` has a final list reference, yet `send` mutates the list. Keep that recorder local to a single-threaded test. If you share a real sender across requests, check the thread-safety guarantees of the handoff object as well as the sender's own fields.

**Key points**
- Never call an overridable hook from a constructor; the override can see default field values.
- Keep retry and queue behavior explicit because it changes what a successful call and a failure mean.
- A final reference does not make the referenced object safe for concurrent use.

## What Choosing an Interface or Abstract Class Is NOT

```mermaid
flowchart LR
    A["Need to share something"] --> B["Share a contract"]
    A --> C["Share a fixed workflow"]
    A --> D["Share a helper"]
    B --> E["Interface"]
    C --> F["Abstract class"]
    D --> G["Composition"]
```
1. `Need to share something` starts the decision, but does not yet justify any particular Java type.
2. `Share a contract` leads to `Interface` when callers need one set of promises across implementations with different internals.
3. `Share a fixed workflow` leads to `Abstract class` when related implementations should inherit the same steps and possibly the same state layout.
4. `Share a helper` leads to `Composition` when implementations only need to call the same utility and should keep control of their own workflow.

### Not a Choice Between Code and No Code

An interface can contain a *default method*: an instance method with a body that implementing classes can inherit. It is useful for behavior written entirely in terms of the contract. It cannot give each implementing object an instance field or run an interface constructor. Interface fields are implicitly `public static final`: they belong to the interface, and the fields themselves cannot be reassigned.

This small extension adds a bulk convenience method without storing data. Its promise is deliberately modest: call `send` in list order, and stop if a call throws. It does not promise a single provider request or all-or-nothing delivery. If the third call fails, the first two may already have handed off their receipts.

```java
package com.example.receipts;

import java.util.List;

public interface BulkReceiptSender extends ReceiptSender {

    default void sendAll(List<Receipt> receipts) {
        for (Receipt receipt : receipts) {
            send(receipt); // Reuse the existing contract, not shared instance state.
        }
    }
}
```

An existing `ReceiptSender` does not automatically become a `BulkReceiptSender`. A class has to declare that it implements the extended interface or inherit that relationship. Also, if a class inherits unrelated default implementations of the same method signature, it must resolve the conflict by overriding the method. Defaults are a way to supply a useful behavior, not a reason to make interfaces large.

### Not a Requirement to Inherit Implementation

The caller can depend on an interface even if none of its implementations share a superclass other than `Object`. The recorder demonstrates that split. In the other direction, two classes can share formatting through composition without exposing a new interface for the formatter. A small concrete formatter is enough if nothing needs to substitute it.

In particular, don't extend `AbstractFormattedReceiptSender` just to get access to receipt formatting if your sender needs to build a provider-specific data object instead of plain text. That subclass would either fight the `final` sequence or route around it. Move the reusable formatting into a collaborator when formatting is the only shared part.

### Not a Guarantee of Substitutability

*Substitutability* means a caller can use one implementation in place of another without breaking the promises it relies on. Java checks the type and method declarations, not the delivery behavior. An implementation that returns normally after silently discarding a receipt can compile and still violate the handoff contract.

A recorder deliberately substitutes test behavior for a provider handoff. That is useful when testing that checkout forwards the correct receipt, but it does not test provider delivery. Test the real adapter separately for what acceptance and failure mean. If implementations genuinely need different promises, give the promises different names rather than making callers inspect which class they received.

**Key points**
- Default methods can share behavior but cannot supply per-object fields or constructors.
- Implementing a contract does not require inheriting its implementation.
- Check substitutability with behavior tests, not just matching method declarations.

## Putting It All Together

The decision in this example belongs at two different boundaries. At the checkout boundary, use `ReceiptSender` because checkout asks every implementation the same question: can you hand off this receipt? At the implementation boundary, use `AbstractFormattedReceiptSender` only for the senders that should follow the same formatting and handoff sequence. A type introduced for one boundary does not have to appear at the other.

```mermaid
flowchart TD
    A["Application wiring"] --> B["Selected sender"]
    A --> C["CheckoutService"]
    B -->|constructor argument| C
    C -->|calls| D["ReceiptSender"]
    D -->|formatted implementation| E["Format and hand off"]
    D -->|recording implementation| F["Record original receipt"]
```
1. `Application wiring` chooses a `Selected sender` for the environment, such as an email sender in the demo or a recorder in a test.
2. `Application wiring` constructs `CheckoutService`; it supplies the `Selected sender` as a constructor argument rather than asking checkout to create one.
3. `CheckoutService` calls `ReceiptSender` after the order is recorded. Its code is the same regardless of the selected object.
4. With a formatted implementation, `Format and hand off` runs the inherited sequence and sends the message through the selected adapter.
5. With the recording implementation, `Record original receipt` stores the receipt for inspection. It does not run the formatted sequence.

If the next channel is another text-based sender with the same guarantees, it can extend the base class. If it needs structured data, it can implement `ReceiptSender` directly. If enough implementations later want the same formatting but different call sequences, extract a formatter and pass it into them. In each case, checkout stays unchanged as long as the handoff contract stays unchanged.

That is the practical test for the design: look at what changes when you add the next sender. A provider change should normally affect that provider's adapter and the code that wires it in. A change in what checkout can rely on is a contract change, and it deserves a review of every implementation. Keep those two kinds of change separate.

**Key points**
- Put the interface at the caller boundary and keep implementation choices in the wiring.
- Use an abstract class for closely related senders with a shared sequence that must stay consistent.
- Change the contract deliberately; change the implementation without making callers care.
