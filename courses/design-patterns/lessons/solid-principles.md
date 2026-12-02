# SOLID Principles

On Monday, your `ShipmentService` quotes a shipping price and books a label with one carrier. It handles one kind of parcel, and the first version fits on a screen. You can follow the whole request without opening another file.

On Tuesday, product changes the price for express shipping. On Wednesday, the carrier changes its booking API. Both changes land in `ShipmentService`, even though one comes from product and the other comes from an external provider. A pricing test now needs carrier settings just to construct the service.

Then you add a second carrier. It implements the same `book` method, but returns `null` when it cannot book a label. Your existing caller treats any normal return as success. The code compiles, but the warehouse gets an order it cannot ship.

After the redesign, pricing can be tested without a carrier, and adding a carrier does not require editing the booking workflow. Both carriers must return a usable label on success or report a failure through the same contract. You still have to decide what to do when a carrier times out; the redesign makes that decision visible rather than making it for you.

**SOLID is a set of five design principles for deciding what should change together, which behavior callers can rely on, and which parts of the code should depend on which others.**

## Five Questions About Change

A *responsibility* is a decision your code owns on behalf of someone. Product owns what a shipment costs. The warehouse owns when a shipment is ready to book. A carrier owns the details of its booking protocol. Several methods can serve one responsibility, and a single method can mix several. Counting methods tells you less than asking who could request a change and why.

A *contract* is what callers can rely on: which inputs are valid, what success means, and how failure is reported. An *abstraction* exposes that contract without requiring callers to know how it is implemented. A Java interface can name the operations, but its signatures alone do not tell you whether a normal return means a label was booked, a request was queued, or nothing happened.

```mermaid
flowchart TD
    Request["Shipment request"] --> Quote["Quote price"]
    Quote --> Price["Pricing rule"]
    Request --> Book["Book label"]
    Book --> Contract["Carrier booking contract"]
    Contract --> Carrier["Selected carrier"]
```
1. `Shipment request` supplies the parcel information for two separate operations. A caller can ask for a quote without booking anything.
2. `Quote price` applies the `Pricing rule`. Changing the express surcharge changes that rule, not the way a label is booked.
3. `Book label` uses the `Carrier booking contract`. The workflow asks for a result it understands, rather than calling a provider-specific method.
4. `Selected carrier` fulfills the `Carrier booking contract`. The provider may change how it books a label without changing what counts as success for the workflow.

**Single Responsibility Principle (SRP): What would make this code change?** Keep decisions that change for the same reason together. The base rate and express surcharge can live in one pricing class because both are part of the pricing policy. A carrier's authentication format belongs elsewhere because a pricing change should not affect it, and an authentication change should not affect pricing.

**Open/Closed Principle (OCP): Which changes can you make by adding code?** Make a stable part of the program open to a known kind of extension without editing that part each time. A second booking provider should not require a new branch in the booking workflow. Adding the provider still requires implementation, tests, and a decision about how to select it. The principle does not say every class must remain untouched forever.

**Liskov Substitution Principle (LSP): What can a caller rely on after a swap?** A replacement must honor the promises made by the type the caller uses. If booking accepts every shipment that meets the published input rules, an implementation cannot silently add a stricter rule. If successful booking returns a label, returning `null` or a tracking number for a booking that never happened breaks the promise. A documented failure is different from an undocumented success.

**Interface Segregation Principle (ISP): Which operations does this caller actually need?** Booking code needs to book. It does not need to cancel, print, or list labels merely because a provider offers those operations. Split an interface when callers need different sets of operations or providers support different capabilities. Keep operations together when callers use them together and the operations share a meaningful contract.

**Dependency Inversion Principle (DIP): Who gets to define the boundary?** The booking workflow depends on the booking contract it needs. The code that talks to a carrier implements that contract. This prevents a provider's API from dictating the vocabulary and failure rules of the workflow. *Constructor injection* is how you hand a dependency to an object when you create it. You can inject a concrete vendor client and still have the workflow depend on vendor details. Injection and inversion solve different problems.

**Key points**
- Separate decisions that change for different reasons, not methods that happen to do different things.
- Add extension points where a kind of change is known or already happening.
- A compatible signature is not proof of compatible behavior.
- Constructor injection supplies a dependency; dependency inversion decides who owns its contract.

## Refactor One Shipment Flow

Start with a small application that accepts a shipment ID, a weight in whole grams, and an express flag. This example handles parcels from 1 to 20,000 grams. Prices are whole US cents: a base price of 500 cents plus 300 cents for express. Weight is validated but does not affect this first pricing rule.

The first design couples quote and booking. Its quote method does not use the carrier, yet you must supply one to construct the service. The workflow also names one concrete implementation.

```java
package com.example.shipping;

import java.util.Objects;

final class CoupledShipmentService {
    private final InMemoryCarrierBooking carrier;

    CoupledShipmentService(InMemoryCarrierBooking carrier) {
        this.carrier = Objects.requireNonNull(carrier, "carrier");
    }

    long quoteCents(ShipmentRequest request) {
        return 500L + (request.express() ? 300L : 0L);
    }

    Label book(ShipmentRequest request) throws BookingFailedException {
        return carrier.book(request); // The workflow names one implementation.
    }
}
```

Use a Java *record* for each value. A record declares the components of a value and supplies an accessor for each. The constructors below reject invalid values at creation time. This narrows the set of inputs that every booking implementation must handle.

```java
package com.example.shipping;

record ShipmentRequest(String shipmentId, int weightGrams, boolean express) {
    ShipmentRequest {
        if (shipmentId == null || shipmentId.isBlank()) {
            throw new IllegalArgumentException("shipmentId is required");
        }
        if (weightGrams < 1 || weightGrams > 20_000) {
            throw new IllegalArgumentException("weight must be 1 to 20000 grams");
        }
    }
}

record Label(String trackingNumber) {
    Label {
        if (trackingNumber == null || trackingNumber.isBlank()) {
            throw new IllegalArgumentException("trackingNumber is required");
        }
    }
}
```

Now separate price calculation from booking. `ShippingPrice` is concrete: there is one formula and no current need to choose between pricing implementations. `CarrierBooking` is an interface because booking has a real variation point. A *checked exception* is subject to Java's compile-time catch-or-declare rules. When a method declares one in its `throws` clause, the caller must catch it or declare that it can propagate. Here it makes booking failure part of the contract rather than an optional convention.

```java
package com.example.shipping;

import java.util.Objects;

final class ShippingPrice {
    long quoteCents(ShipmentRequest request) {
        return 500L + (request.express() ? 300L : 0L);
    }
}

interface CarrierBooking {
    /**
     * Books a valid request. Successful return means the booking was confirmed
     * and the returned label is non-null. A failure does not prove that no
     * booking occurred.
     */
    Label book(ShipmentRequest request) throws BookingFailedException;
}

final class BookingFailedException extends Exception {
    BookingFailedException(String message) {
        super(message);
    }
}

final class ShipmentBooking {
    private final CarrierBooking carrier;

    ShipmentBooking(CarrierBooking carrier) {
        this.carrier = Objects.requireNonNull(carrier, "carrier");
    }

    Label book(ShipmentRequest request) throws BookingFailedException {
        return carrier.book(request); // The workflow uses the booking contract.
    }
}
```

`ShipmentBooking` is intentionally thin. It gives you a place to put workflow decisions when they appear, such as requiring an approved shipment before contacting a carrier. If it remains a one-line forwarder and no separate workflow is needed, use `CarrierBooking` directly. A wrapper is not a design improvement merely because it has a name.

The sample carrier runs locally and keeps confirmed labels in a map, a lookup from a key to a value. A *test double* is a replacement used to exercise code without the real dependency. This one lets us demonstrate a booking call without an account, credentials, or a network. In a production implementation, confirmation would come from the carrier, not this map.

```java
package com.example.shipping;

import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

final class InMemoryCarrierBooking implements CarrierBooking {
    private final ConcurrentMap<ShipmentRequest, Label> confirmed =
            new ConcurrentHashMap<>();

    @Override
    public Label book(ShipmentRequest request) {
        return confirmed.computeIfAbsent(request, shipment -> new Label(
                "LOCAL-" + shipment.shipmentId() + "-" + shipment.weightGrams()
                        + (shipment.express() ? "-E" : "-S")));
    }
}

final class NullReturningCarrierBooking implements CarrierBooking {
    @Override
    public Label book(ShipmentRequest request) {
        return null; // Wrong: normal return promises a confirmed label.
    }
}

final class RejectingCarrierBooking implements CarrierBooking {
    @Override
    public Label book(ShipmentRequest request) throws BookingFailedException {
        throw new BookingFailedException("Carrier rejected booking"); // No false success.
    }
}
```

A *composition root* is the place where you construct the application's objects and connect them. Here it is `main`. This example needs no framework: ordinary constructor calls make it clear which implementation is chosen. Each Java block belongs in its own file in the same `com.example.shipping` package; name the file for `ShippingDemo` `ShippingDemo.java`.

```java
package com.example.shipping;

public final class ShippingDemo {
    public static void main(String[] args) throws BookingFailedException {
        var request = new ShipmentRequest("S-42", 1_500, true);
        var pricing = new ShippingPrice();
        var booking = new ShipmentBooking(new InMemoryCarrierBooking());

        System.out.println(pricing.quoteCents(request));
        System.out.println(booking.book(request).trackingNumber());
    }
}
```

```text
800
LOCAL-S-42-1500-E
```

```mermaid
flowchart TD
    Main["ShippingDemo"] --> Price["ShippingPrice"]
    Main --> Local["InMemoryCarrierBooking"]
    Main --> Booking["ShipmentBooking"]
    Booking --> Contract["CarrierBooking"]
    Local --> Contract
```
1. `ShippingDemo` constructs `ShippingPrice`, which calculates the quote without a carrier.
2. `ShippingDemo` constructs `InMemoryCarrierBooking`, which provides the local implementation.
3. `ShippingDemo` passes `InMemoryCarrierBooking` into the `ShipmentBooking` constructor. This is where the application chooses what will perform the booking.
4. `ShipmentBooking` names `CarrierBooking`, not the local implementation, in its field and constructor.
5. `InMemoryCarrierBooking` implements `CarrierBooking`, so Java accepts it wherever the program requires that contract.

**Key points**
- Keep the price formula concrete until there is a reason to vary its implementation.
- Choose the carrier where you assemble the application, not inside the booking workflow.
- Model both success and failure; `null` is not a confirmed label.
- Remove a forwarding class if no workflow decision needs a home.

## Under the Hood

SOLID does not add a runtime mechanism. In the booking example, the tools doing the work are the Java compiler, the Java Virtual Machine (JVM), and the JDK map implementation. Following the call shows exactly what the interface changes and what it does not.

At compile time, the compiler checks the call `new ShipmentBooking(new InMemoryCarrierBooking())`. The constructor expects `CarrierBooking`, and `InMemoryCarrierBooking` declares that it implements it. The compiler also checks that the implementation supplies a public `book` method with the right parameter and return types. The type check does not verify that a provider booked a label or enforce the documented non-null promise. Returning `null` is legal for the reference return type `Label`. Both the legitimate test double and the broken one pass the type check.

The compiler emits the booking call in `ShipmentBooking.book` as an `invokeinterface` instruction. A JVM *instruction* is an operation in the compiled class file. Here the instruction refers to `CarrierBooking.book`, not `InMemoryCarrierBooking.book`. The workflow's class file does not need to name the local implementation for the call to work.

```mermaid
sequenceDiagram
    participant Main as Main
    participant Flow as Booking
    participant JVM as JVM
    participant Local as Local
    participant Map as Map
    Main->>Local: Construct carrier
    Local->>Map: Create confirmation map
    Main->>Flow: Construct with carrier
    Main->>Flow: Book shipment
    Flow->>JVM: invokeinterface book
    JVM->>Local: Call receiver method
    Local->>Map: computeIfAbsent
    Map-->>Local: Return label
    Local-->>Flow: Return label
    Flow-->>Main: Return label
```
1. `Main`, the `ShippingDemo.main` method, constructs `Local`, the `InMemoryCarrierBooking` instance. The selection happens once here, not on every booking call.
2. `Local` creates `Map`, its `ConcurrentHashMap`, during construction. This map belongs to that carrier instance and starts empty.
3. `Main` constructs `Booking`, the `ShipmentBooking` instance, with `Local` as the argument. `Booking` rejects a null dependency and stores the reference in its final `CarrierBooking` field.
4. `Main` calls `Booking` with the already validated `ShipmentRequest`. The quote is independent and is not part of this call.
5. `Booking` reads the carrier reference and executes `invokeinterface` for `book`. It supplies the shipment request as the argument.
6. `JVM` uses the actual receiver object to select the implementing method. In this run that method is `Local.book`. The JVM is shown separately to explain method selection; it is not another service or thread.
7. `Local` calls `computeIfAbsent` on `Map`. If a label is already present for that key, the map uses it. Otherwise it computes and installs a label atomically for the key.
8. `Map` returns the existing or newly created `Label` to `Local`.
9. `Local` returns that same `Label` to `Booking`. No conversion or additional confirmation occurs in the workflow.
10. `Booking` returns the `Label` to `Main`, which reads and prints its tracking number.

At startup, this application builds the objects and stores their references. It does not precompute labels or allocate a new carrier for each shipment. At call time, the JVM selects the implementation from the *receiver*, the object on which you invoke the method. A JIT compiler, which compiles frequently executed code to machine code while the program runs, may optimize a call when it can identify the receiver type. The `invokeinterface` instruction describes the call's semantics, not a fixed performance cost.

The map keys are `ShipmentRequest` records. Their generated equality and hash code use all three components, so two separate request objects with the same ID, weight, and express flag identify the same entry in this example. A different weight or express flag identifies a different entry even if the shipment ID is unchanged. That is useful for the demonstration, but it is not a production policy for duplicate bookings. The map belongs to one process and loses its contents when the process exits.

All calls in the diagram run on the main thread. Neither the interface call nor `computeIfAbsent` submits background work. If multiple request threads share one carrier instance in a server, they also share its map. `ConcurrentHashMap` supports concurrent access, but the function passed to `computeIfAbsent` must still stay short: some updates can block while a computation runs. Creating a value locally is suitable here. Making a slow network call inside that function is not.

If `RejectingCarrierBooking` is the receiver instead, the same interface instruction selects its `book` method. That method throws, and the exception travels back through `ShipmentBooking.book` because the workflow does not catch it. Substitution preserves the workflow's control flow: a label means success, while an exception sends the caller down its failure path. The JVM enforces method selection, not the business meaning of either path.

### See It Yourself

Save the example files under `src/com/example/shipping`. Compile them, run the demo, and disassemble the workflow and the local implementation. `javap -c` disassembles the method bodies it displays. Add `-p` to include private methods, such as the generated lambda body in `InMemoryCarrierBooking`.

```bash
mkdir -p out
javac -d out src/com/example/shipping/*.java
java -cp out com.example.shipping.ShippingDemo
javap -classpath out -c com.example.shipping.ShipmentBooking
javap -classpath out -c com.example.shipping.InMemoryCarrierBooking
```

In `ShipmentBooking.book`, look for the field read followed by `invokeinterface` for `CarrierBooking.book`. In `InMemoryCarrierBooking.book`, find the call to `computeIfAbsent`. Set a breakpoint in `InMemoryCarrierBooking.book` to see the receiver and the current thread. Then substitute `RejectingCarrierBooking` in `ShippingDemo` and step through the call again. The workflow class is unchanged; the receiver and the result are different.

**Key points**
- The compiler checks type compatibility; tests must check the meaning of success and failure.
- Startup creates the objects and chooses the dependency; the JVM selects the method when you call it.
- An interface call does not create a thread, make a call asynchronous, or add a network hop.
- Concurrent access to a local map is not a guarantee against duplicate external bookings.

## When a Carrier Gets Slow

A real booking implementation makes an external request. Suppose the carrier confirms a booking, but its response never reaches you. Your application hits a *timeout*, the limit on how long it waits. It knows it did not receive a label. It does not know whether a label was created.

That distinction is why `BookingFailedException` does not promise that no booking occurred. A production contract often needs to distinguish a definite rejection, such as a provider rejecting the address, from an uncertain outcome after a timeout. The right place to interpret provider-specific responses is the provider implementation. The decision to cancel, investigate, or wait for confirmation belongs to the workflow that owns the shipment.

```mermaid
flowchart TD
    Book["Send booking request"] --> Outcome["Classify booking attempt outcome"]
    Outcome --> Confirmed["Confirmed label"]
    Outcome --> Rejected["Definite rejection"]
    Outcome --> Unknown["Unknown outcome"]
    Unknown --> Check["Check booking status"]
    Check --> Record["Record confirmed booking"]
    Check --> Review["Keep pending for review"]
```
1. `Send booking request` asks the carrier to create a label for the shipment.
2. `Classify booking attempt outcome` considers either the carrier's response or a failure to receive one. A timeout after sending the request does not establish that the carrier rejected it.
3. `Confirmed label` means the carrier confirmed the booking and supplied the information your caller expects. The success path can use it to advance the shipment.
4. `Definite rejection` means the carrier reports that it did not accept the booking. The caller can report the problem without treating the shipment as booked.
5. `Unknown outcome` means the booking may have happened. Leave the shipment pending rather than issuing another request just to see if it works.
6. `Check booking status` tries to resolve the uncertainty, for example by looking up the shipment using a reference the provider supports.
7. `Record confirmed booking` stores the result if that check finds the booking. Do not create a second label.
8. `Keep pending for review` preserves the uncertainty if the check cannot resolve it. A failed lookup is not automatically proof that the original booking never happened.

A *retry* repeats an attempt after failure. Repeating a booking blindly can buy two labels. If the carrier supports an *idempotency key*, a stable identifier it uses to recognize repeat submissions of the same operation, use the same key for retries of that booking within the carrier's stated rules. Otherwise, check status if possible, or hold the shipment for review. Do not infer an external guarantee from the fact that the local test double returns the same value twice.

Slow providers also consume capacity. With a synchronous implementation, the calling thread waits for the result. If the provider slows down, more requests stay in flight; they can occupy connections and build a queue. Retrying immediately increases the amount of work when the provider is already struggling. Bound the time spent waiting and the number of simultaneous calls. Decide at the workflow or caller boundary what should happen when that capacity is used up. Track confirmed bookings, definite rejections, and uncertain outcomes separately so you can see which failure mode you have.

Before introducing a real provider, write *contract tests*: the same behavioral checks applied to each implementation. Tests at this boundary should check a confirmed response, a definite rejection, and a lost response. A unit test for the workflow can supply a local replacement; a test of the provider implementation must also exercise how it interprets the provider's actual response format. The checks below show the two branches the simple lesson contract can express. They do not pretend to test a live provider.

```java
package com.example.shipping;

public final class CarrierContractChecks {
    public static void main(String[] args) throws BookingFailedException {
        var request = new ShipmentRequest("S-42", 1_500, true);
        verifyConfirmedBooking(new InMemoryCarrierBooking(), request);
        verifyReportedFailure(new RejectingCarrierBooking(), request);
    }

    static void verifyConfirmedBooking(CarrierBooking carrier, ShipmentRequest request)
            throws BookingFailedException {
        Label label = carrier.book(request);
        if (label == null || label.trackingNumber().isBlank()) {
            throw new AssertionError("Confirmed booking must return a usable label");
        }
    }

    static void verifyReportedFailure(CarrierBooking carrier, ShipmentRequest request) {
        try {
            carrier.book(request);
        } catch (BookingFailedException expected) {
            return;
        }
        throw new AssertionError("Failed booking must not return normally");
    }
}
```

Temporarily pass `new NullReturningCarrierBooking()` to either check. Both fail for the same underlying reason: returning normally after an unsuccessful booking violates the contract. For a real carrier, also verify that the request you sent and the response you accepted refer to the same shipment. A nonblank tracking number alone cannot establish that.

**Key points**
- A lost response is not a rejected booking.
- Retry an external write only when the provider's guarantees or a confirmed status make it safe.
- Bound waiting time and concurrent calls; retries consume capacity too.
- Test the provider's behavior at the boundary, not just its method signatures.

## What SOLID Is NOT

### An Interface for Every Class

`ShippingPrice` needs neither an interface nor a factory to make its formula testable. Its calculation is local, deterministic, and easy to call directly. An extra type would require a reader to navigate another file without learning anything new. The booking interface earns its place because provider details vary independently and callers need a shared promise about the result.

### A Ban on Conditionals or Edits

The express flag belongs in the price calculation. It is a small business decision expressed directly in code. Changing the surcharge from 300 to 400 cents should change the pricing class. OCP is useful when adding a second carrier would otherwise make you edit the workflow, its caller, and its tests just to repeat the same carrier-selection branch in several places. It's not a reason to split one readable calculation into multiple classes.

### An Excuse to Pretend Capabilities Match

Suppose one provider books labels immediately and another only accepts jobs for later processing. A caller that expects a confirmed `Label` cannot substitute the second provider by making it return a job ID in the tracking-number field. An interface that exposes “submit job” and “check result” is more honest for the second capability. Alternatively, build an implementation that waits for real confirmation if that waiting behavior fits the workflow's time budget. Do not pass one result off as the other.

```mermaid
flowchart TD
    Promise["Caller needs a confirmed label"] --> Check["Does normal return confirm booking?"]
    Check -->|Yes| Fit["Use CarrierBooking"]
    Check -->|No| Different["Model job submission separately"]
```
1. `Caller needs a confirmed label` states the requirement before you compare provider APIs. Use that requirement to judge whether a provider fits.
2. `Does normal return confirm booking?` asks about observable behavior, not whether you can convert the provider's response into a Java `String`.
3. The `Yes` branch goes to `Use CarrierBooking`. The implementation can report a confirmed label on success and must still use the agreed failure path.
4. The `No` branch goes to `Model job submission separately`. A submitted job is a different result with a different next step, so the caller must know that booking is not yet confirmed.

**Key points**
- Add interfaces for useful boundaries, not to satisfy a rule about class counts.
- Leave simple decisions where readers expect to find them.
- If two providers make different promises, model the difference instead of hiding it in a return value.

## Putting It All Together

Return to the warehouse. Product can change the express surcharge in `ShippingPrice` and verify that the quote changes from 800 to 900 cents, with no carrier involved. A provider API change stays in the code that talks to that provider, as long as the new API can still satisfy `CarrierBooking`. A new provider with the same behavior gets a new implementation and different wiring at the composition root. The workflow does not learn a provider name just because the application has another choice.

Use the five principles as questions in a code review, not as five requirements to satisfy with five new classes. First ask what decision is changing and who owns it. Then ask what should remain stable when the change lands. If you add a boundary, write down what counts as success, failure, and uncertainty before swapping any implementation. Finally, check the path under failure: who waits, who decides whether to repeat the call, and who can tell whether it succeeded?

```mermaid
flowchart TD
    Change["New shipment requirement"] --> Owner["Identify the decision owner"]
    Owner --> Stable["Write the caller promise"]
    Stable --> Fit["Choose the smallest change"]
    Fit --> Test["Verify behavior and failure"]
```
1. `New shipment requirement` is the specific request, such as increasing the express surcharge or adding a carrier.
2. `Identify the decision owner` locates the existing rule or boundary that should change. Pricing owns the surcharge; booking owns the meaning of a confirmed label.
3. `Write the caller promise` states what must remain true. A quote stays local, and a successful booking still returns a usable label.
4. `Choose the smallest change` edits the formula for a rate change or adds a compatible implementation for a new provider. It adds a new contract only if callers need a different capability.
5. `Verify behavior and failure` checks the price directly, checks each booking implementation against its contract, and checks how the workflow responds to a rejection or timeout.

The result is not fewer lines of code. It is a smaller set of decisions you have to reconsider for each change. That trade is worth making when the decisions change independently and the boundary gives callers something precise to rely on. When a direct call is easier to understand and no independent change needs a boundary, keep the direct call.

**Key points**
- Put each change where the underlying decision belongs.
- Make extension points explicit and keep them narrow.
- Verify that every implementation keeps the same promises under failure.
- Prefer the smallest design that makes the next real change safe.
