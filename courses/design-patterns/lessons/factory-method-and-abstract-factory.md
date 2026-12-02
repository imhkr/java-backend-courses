# Factory Method and Abstract Factory

Your orders service ships every parcel through Northstar. The shipping workflow checks that the parcel has a destination, asks Northstar for a price, and creates a shipping label if the price is acceptable. The first version constructs the Northstar clients inside the workflow. With one carrier, that is easy to read.

Then you add HarborPoint as a second carrier. A HarborPoint label must use a HarborPoint quote reference: a Northstar reference is meaningless to it. You add a carrier check to the pricing step and another to the label step. Now the workflow has two places where it can disagree with itself.

The first change is to let a carrier-specific subclass supply the one component the shared workflow needs. The workflow still owns the order of operations. It no longer knows which class talks to the carrier.

The second change is to move the creation of related components into a separate object. The caller picks a carrier once, and that object supplies both pricing and labeling. Adding another carrier no longer means editing both steps of the workflow.

**Factory Method lets a subclass decide which object a shared operation creates, while Abstract Factory gives a caller one interface for creating a matching family of objects without naming their concrete classes.**

## Choose the Creation Boundary

Before you introduce a factory, ask what varies. A *product* is the object being supplied. A *creator* is the class that owns the shared operation and asks for a product. In this example, the creator's shared operation calls a factory method that a subclass overrides. The pattern does not require a separate shared operation; a client can also call the factory method directly. In our example, the product is a `RateQuoter`, and the creator runs a rate preview. The subclass chooses the quoter; it does not decide how to validate a parcel or check the price.

An *Abstract Factory* is an interface or abstract class for creating several related product types. A *product family* is one compatible set of those products. Northstar's quoter and label issuer form one family; HarborPoint's form another. The important part is not that a factory has two methods. It is that picking the factory once is how the caller picks the compatibility rules for both products.

```mermaid
flowchart TD
    Start["Creation varies"] --> Question["What must vary together?"]
    Question -->|"One product in an inherited operation"| Method["Factory Method"]
    Question -->|"Several compatible product types"| Family["Abstract Factory"]
    Question -->|"One dependency supplied by the caller"| Constructor["Constructor injection"]
```
1. **Creation varies** when a second carrier makes a hard-coded `new` inappropriate for at least one caller.
2. **What must vary together?** identifies the decision you want to make in one place, rather than counting constructor calls.
3. For **One product in an inherited operation**, **Factory Method** lets each subclass supply the product while preserving the creator's operation.
4. For **Several compatible product types**, **Abstract Factory** lets the caller select a family and then request its individual products.
5. For **One dependency supplied by the caller**, **Constructor injection** passes that dependency into the constructor. If you do not need an inherited operation to choose when to create it, you can skip Factory Method.

Both patterns move knowledge of concrete classes out of the code that uses them. Neither gets rid of `new`; it moves `new` to code that is supposed to know the concrete type. The trade-off is where you put the variation. Factory Method adds a subclass relationship. Abstract Factory adds an object the caller must receive or select.

**Key points**
- Factory Method varies one creation step inside an inherited operation.
- Abstract Factory makes one selection govern several related creation steps.
- If the caller already has the object you need, a constructor parameter is often enough.

## Build the Two Versions

The example uses local carrier stand-ins so you can run it without credentials or a network. A `Shipment` contains a parcel ID and a destination postal code. A `RateQuote` contains a carrier reference and a price in cents. Using integer cents keeps the examples focused on creation rather than decimal arithmetic. The fixed prices are sample values, not carrier pricing rules.

Use the same package throughout. Save each lesson Java block in a separate `.java` file under `com/example/shipping`. Name the files containing public types `ShippingModel.java` and `ShippingDemo.java`. For the package-private blocks, use `CarrierProducts.java`, `RatePreview.java`, `CarrierFactory.java`, `CarrierShippingRouter.java`, and `InjectedRatePreview.java`. These domain types are shared by both versions:

```java
package com.example.shipping;

record Shipment(String parcelId, String postalCode) {
    Shipment {
        if (parcelId == null || parcelId.isBlank()) {
            throw new IllegalArgumentException("Parcel ID is required");
        }
        if (postalCode == null || postalCode.isBlank()) {
            throw new IllegalArgumentException("Postal code is required");
        }
    }
}

record RateQuote(String reference, long amountCents) {
    void requireWithin(long limitCents) {
        if (amountCents > limitCents) {
            throw new IllegalStateException("Quote exceeds the price limit");
        }
    }
}

record ShippingLabel(String carrier, String parcelId, String trackingCode) {}

interface RateQuoter {
    RateQuote quote(Shipment shipment);
}

interface LabelIssuer {
    ShippingLabel issue(Shipment shipment, RateQuote quote);
}

public final class ShippingModel {
    private ShippingModel() {}
}
```

The concrete products own the carrier-specific behavior. A label issuer checks the quote reference before creating a label. The prefix check is only a small stand-in for a provider validating a quote against its own records; a prefix is not proof that a quote is valid or belongs to the parcel.

```java
package com.example.shipping;

final class NorthstarRateQuoter implements RateQuoter {
    @Override
    public RateQuote quote(Shipment shipment) {
        return new RateQuote("NS-Q-" + shipment.parcelId(), 875);
    }
}

final class HarborPointRateQuoter implements RateQuoter {
    @Override
    public RateQuote quote(Shipment shipment) {
        return new RateQuote("HP-Q-" + shipment.parcelId(), 725);
    }
}

final class NorthstarLabelIssuer implements LabelIssuer {
    @Override
    public ShippingLabel issue(Shipment shipment, RateQuote quote) {
        if (!quote.reference().startsWith("NS-Q-")) {
            throw new IllegalArgumentException("Expected a Northstar quote");
        }
        return new ShippingLabel(
                "Northstar", shipment.parcelId(), "NS-L-" + shipment.parcelId());
    }
}

final class HarborPointLabelIssuer implements LabelIssuer {
    @Override
    public ShippingLabel issue(Shipment shipment, RateQuote quote) {
        if (!quote.reference().startsWith("HP-Q-")) {
            throw new IllegalArgumentException("Expected a HarborPoint quote");
        }
        return new ShippingLabel(
                "HarborPoint", shipment.parcelId(), "HP-L-" + shipment.parcelId());
    }
}

final class CarrierProducts {
    private CarrierProducts() {}
}
```

### Factory Method: One Product Inside a Shared Operation

`RatePreview` keeps the workflow in `preview`: check the limit, obtain a quoter, ask for a quote, and enforce the limit. Declaring `preview` as `final` makes that sequence the same for every subclass. The only step subclasses can replace is `createQuoter()`.

```java
package com.example.shipping;

abstract class RatePreview {
    final RateQuote preview(Shipment shipment, long limitCents) {
        if (limitCents < 0) {
            throw new IllegalArgumentException("Price limit must not be negative");
        }
        RateQuoter quoter = createQuoter(); // The subclass supplies the product.
        RateQuote quote = quoter.quote(shipment);
        quote.requireWithin(limitCents);
        return quote;
    }

    protected abstract RateQuoter createQuoter();
}

final class NorthstarRatePreview extends RatePreview {
    @Override
    protected RateQuoter createQuoter() {
        return new NorthstarRateQuoter();
    }
}

final class HarborPointRatePreview extends RatePreview {
    @Override
    protected RateQuoter createQuoter() {
        return new HarborPointRateQuoter();
    }
}
```

This works when you already have a shared operation and want a narrow subclass extension point. If the only reason for a subclass is to return a quoter that a caller already owns, pass that quoter to the constructor instead. Also notice when the method runs: `preview()` calls `createQuoter()` after construction. Calling an overridable method from the superclass constructor would let the override run before the subclass has initialized its own fields.

### Abstract Factory: A Matching Pair

A shipping workflow needs more than a rate preview. It needs a label issuer from the same carrier. Here, the factory is a separate collaborator rather than a superclass. `ShippingWorkflow` receives it by constructor injection: the caller hands the workflow a ready-to-use dependency instead of asking the workflow to find one.

```java
package com.example.shipping;

interface CarrierFactory {
    RateQuoter createQuoter();

    LabelIssuer createLabelIssuer();
}

final class NorthstarCarrierFactory implements CarrierFactory {
    @Override
    public RateQuoter createQuoter() {
        return new NorthstarRateQuoter();
    }

    @Override
    public LabelIssuer createLabelIssuer() {
        return new NorthstarLabelIssuer();
    }
}

final class HarborPointCarrierFactory implements CarrierFactory {
    @Override
    public RateQuoter createQuoter() {
        return new HarborPointRateQuoter();
    }

    @Override
    public LabelIssuer createLabelIssuer() {
        return new HarborPointLabelIssuer();
    }
}

final class ShippingWorkflow {
    private final CarrierFactory factory;

    ShippingWorkflow(CarrierFactory factory) {
        this.factory = factory;
    }

    ShippingLabel ship(Shipment shipment, long limitCents) {
        if (limitCents < 0) {
            throw new IllegalArgumentException("Price limit must not be negative");
        }
        RateQuote quote = factory.createQuoter().quote(shipment);
        quote.requireWithin(limitCents);
        return factory.createLabelIssuer().issue(shipment, quote);
    }
}
```

```mermaid
flowchart LR
    Workflow["ShippingWorkflow"] -->|"uses one per instance"| Factory["CarrierFactory"]
    Factory -->|"Northstar implementation"| Northstar["Northstar family"]
    Factory -->|"HarborPoint implementation"| HarborPoint["HarborPoint family"]
    Northstar --> NQ["NorthstarRateQuoter"]
    Northstar --> NL["NorthstarLabelIssuer"]
    HarborPoint --> HQ["HarborPointRateQuoter"]
    HarborPoint --> HL["HarborPointLabelIssuer"]
```
1. **ShippingWorkflow** holds one **CarrierFactory** per instance so there is no second carrier decision after it obtains the quote.
2. With `NorthstarCarrierFactory`, **CarrierFactory** represents the **Northstar family**. That factory supplies **NorthstarRateQuoter** for the quote and **NorthstarLabelIssuer** for the label.
3. With `HarborPointCarrierFactory`, **CarrierFactory** represents the **HarborPoint family**. That factory supplies **HarborPointRateQuoter** for the quote and **HarborPointLabelIssuer** for the label.

One factory makes the correct pairing easy to express, but the interface does not prove compatibility. Java would accept a `CarrierFactory` that returns one product from each carrier because both objects satisfy their individual return types. Test that each concrete factory can produce a quote and issue a label from it. Retain validation at the carrier boundary rather than treating the factory as proof.

**Key points**
- `RatePreview` owns the operation; its subclasses implement only the creation step.
- `ShippingWorkflow` receives a factory instead of inheriting carrier behavior.
- Test families as pairs: a type check alone does not establish that a quoter and an issuer agree.

## Under the Hood

There is no special Java runtime facility for either pattern. The compiler emits ordinary constructor calls, method calls, and field access. The useful distinction is how a call chooses its implementation. *Dynamic dispatch* means that an overridable instance method runs the implementation for the receiver's actual class, not just the type written in the variable declaration.

With Factory Method, consider `RatePreview preview = new NorthstarRatePreview();`. The variable has type `RatePreview`, but the object is a `NorthstarRatePreview`. Calling `preview.preview(shipment, 1_000)` runs the final method declared in `RatePreview`. Inside it, `createQuoter()` is called on `this`, which still refers to that `NorthstarRatePreview`. The JVM therefore selects the Northstar override. That override constructs a product and returns it as `RateQuoter`. The following call to `quote` dispatches again, this time to the quoter's implementation. The superclass never needs to cast either object or inspect the carrier name.

Abstract Factory moves the first dispatch to a different receiver. The workflow's receiver is a `ShippingWorkflow`; the receiver of `createQuoter()` is the factory kept in its `factory` field. The same field supplies the receiver of `createLabelIssuer()`. This is why the workflow can be a final class: no one needs to override a workflow method to change what it creates.

```mermaid
sequenceDiagram
    participant Caller
    participant W as Workflow
    participant F as Northstar factory
    participant Q as Northstar quoter
    participant R as RateQuote
    participant I as Northstar issuer
    Caller->>W: ship(shipment, limitCents)
    Note over W: Check that limitCents is nonnegative
    W->>F: createQuoter()
    F-->>W: Northstar quoter
    W->>Q: quote(shipment)
    Q-->>W: RateQuote for 875 cents
    W->>R: requireWithin(limitCents)
    alt Price exceeds limit
        R-->>W: throws IllegalStateException
        W-->>Caller: propagates exception
    else Price within limit
        R-->>W: returns normally
        W->>F: createLabelIssuer()
        F-->>W: Northstar issuer
        W->>I: issue(shipment, quote)
        I-->>W: Northstar label
        W-->>Caller: shipping label
    end
```
1. **Caller** invokes `ship` on **Workflow** with a valid shipment and a limit of 1,000 cents. **Workflow** checks that the limit is nonnegative.
2. **Workflow** calls `createQuoter` on **Factory**. The receiver is a `NorthstarCarrierFactory`, so its implementation constructs a `NorthstarRateQuoter` and returns it to **Workflow**.
3. **Workflow** calls `quote` on **Quoter** with the shipment. **Quoter** returns a `RateQuote` containing a Northstar reference and a price of 875 cents.
4. **Workflow** calls `requireWithin` on the returned **RateQuote**. For the 1,000-cent cap it returns normally. If the price exceeds the cap, it throws and **Workflow** propagates the exception without requesting an issuer.
5. **Workflow** calls `createLabelIssuer` on the same **Factory**. Its Northstar implementation constructs and returns a `NorthstarLabelIssuer`.
6. **Workflow** calls `issue` on **Issuer** with both the shipment and the quote. **Issuer** checks the Northstar reference and returns a `ShippingLabel`.
7. **Workflow** returns that label to **Caller**. The factory chose the implementations; the workflow chose the call order.

### What Exists Before a Request

The code that assembles dependencies is the *composition root*. For a command-line program, `main` can be that root. Constructing a `NorthstarCarrierFactory` and passing it into `new ShippingWorkflow(factory)` builds the factory and saves its reference in the workflow. Neither product exists yet in this example. You can construct the workflow once and call `ship` many times.

Each call to `ship` keeps its quote and temporary product references local to that call. The `RateQuote` and `ShippingLabel` are record objects, and their fields are primitive values or immutable strings. The carrier factory and the workflow have no changing per-shipment fields. Concurrent callers can use these particular objects without sharing a parcel's quote or label through the workflow.

All calls shown are synchronous: they execute on the calling thread, and each call returns or throws before the next one starts. Neither factory pattern starts threads, pools objects, or delays work automatically. It is the code inside `createQuoter()` that decides whether to allocate a product, return an existing stateless one, or construct a small wrapper around a shared client.

### See It Yourself

After compiling the lesson sources to `out`, disassemble the two workflow classes with the JDK's `javap` tool:

```bash
javap -classpath out -c -p \
  com.example.shipping.RatePreview \
  com.example.shipping.ShippingWorkflow
```

In `RatePreview.preview`, find the `invokevirtual` instruction for `createQuoter` and the `invokeinterface` instruction for `RateQuoter.quote`. The first call names the superclass method in the bytecode, even though a call on a Northstar receiver runs the subclass override. In `ShippingWorkflow.ship`, find the `getfield` instruction for `factory` and the `invokeinterface` instructions for the two `CarrierFactory` methods. To see which implementations run, set breakpoints in `NorthstarRatePreview.createQuoter` and `NorthstarCarrierFactory.createQuoter`, then run `ShippingDemo` from the final section.

**Key points**
- Factory Method dispatches on the creator; Abstract Factory dispatches on a separate factory object.
- Creating the workflow stores a dependency; calling `ship` creates the products in this implementation.
- The code runs on the caller's thread, and a failed price check stops the call before label creation.

## Keep Factories Cheap and Selections Consistent

The main production bug is making the same business decision twice. A migration might add a HarborPoint option to pricing and leave label issuance pinned to Northstar. If the HarborPoint quote passes the cap, the Northstar issuer throws `IllegalArgumentException: Expected a Northstar quote`. If a real provider does not reject the mismatch early, the error can surface later as an unusable label or a parcel that cannot be reconciled with its quote.

```java
package com.example.shipping;

final class SplitCarrierShipping {
    ShippingLabel ship(Shipment shipment, boolean useHarborPoint, long limitCents) {
        RateQuoter quoter = useHarborPoint
                ? new HarborPointRateQuoter()
                : new NorthstarRateQuoter();
        RateQuote quote = quoter.quote(shipment);
        quote.requireWithin(limitCents);
        LabelIssuer issuer = new NorthstarLabelIssuer(); // Wrong: ignores the selection.
        return issuer.issue(shipment, quote);
    }
}

enum Carrier {
    NORTHSTAR,
    HARBOR_POINT
}

final class CarrierShippingRouter {
    private final ShippingWorkflow northstar;
    private final ShippingWorkflow harborPoint;

    CarrierShippingRouter(ShippingWorkflow northstar, ShippingWorkflow harborPoint) {
        this.northstar = northstar;
        this.harborPoint = harborPoint;
    }

    ShippingLabel ship(Carrier carrier, Shipment shipment, long limitCents) {
        ShippingWorkflow workflow = switch (carrier) { // Choose the family once.
            case NORTHSTAR -> northstar;
            case HARBOR_POINT -> harborPoint;
        };
        return workflow.ship(shipment, limitCents);
    }
}
```

The router is the right place to name the available carriers; the workflow is the right place to enforce a price limit. In a service that takes a carrier code from an HTTP request, validate and convert that code before calling the router. If a caller asks for an unsupported carrier, reject it rather than quietly sending the package with your default provider. If carrier choice depends on settings that can change, take the choice once per shipment operation. Do not reread it when creating the next product.

```mermaid
flowchart TD
    Input["Carrier code"] --> Valid{"Supported?"}
    Valid -->|"No"| Reject["Reject before carrier calls"]
    Valid -->|"Yes"| Select["Select one workflow"]
    Select --> Cap{"Price limit nonnegative?"}
    Cap -->|"No"| InvalidLimit["Reject before carrier calls"]
    Cap -->|"Yes"| Quote["Get quote from chosen family"]
    Quote --> Limit{"Within price limit?"}
    Limit -->|"No"| Stop["Stop without issuing"]
    Limit -->|"Yes"| Label["Issue label from same family"]
```
1. **Carrier code** is the caller's requested carrier. **Supported?** checks whether the application can map that code to a configured carrier.
2. On **No**, **Reject before carrier calls** tells the caller that the selection is invalid without making a pricing or labeling request.
3. On **Yes**, **Select one workflow** binds the operation to a single factory. The workflow rejects a negative price limit before making any carrier calls. With a nonnegative limit, **Get quote from chosen family** requests a price from that factory's quoter.
4. **Within price limit?** compares the returned price with the caller's cap. On **No**, **Stop without issuing** avoids purchasing a label the caller did not authorize.
5. On **Yes**, **Issue label from same family** passes the original quote to the matching issuer without repeating carrier selection.

### Separate Object Creation From I/O

The sample products are tiny. In production, a product might wrap an HTTP client that manages connections. Do not build a new transport and connection pool for each call to a factory method. Under load, that discards connection reuse, repeats connection setup, and multiplies the number of pools competing for sockets. Construct long-lived clients in application wiring and pass them into factories or products. Share clients only when their thread-safety contract permits it.

It is fine for a factory to return an existing product when that product is safe for concurrent use and carries no per-request state. It is not fine to store the current quote or parcel in a shared product so that the next method can retrieve it. Keep that state in method arguments, as `issue(shipment, quote)` does, so interleaved requests cannot overwrite one another's data.

Network calls still need their own failure handling. If a carrier times out during label issuance, the service cannot infer that no label was purchased: the carrier might have processed the request and lost the response. Retry only with a way to prevent duplicates, such as an idempotency key the carrier honors. That is a stable identifier for one intended operation, reused on retries. If the provider has no such guarantee, check the outcome before attempting another purchase. A matching factory family prevents a compatibility mistake, not a duplicate side effect.

**Key points**
- Select the carrier once per shipment operation; reject unsupported choices at the boundary.
- Reuse safe network clients instead of opening a new transport for each product.
- Keep per-shipment data local and handle uncertain label purchases explicitly.

## What Factory Method and Abstract Factory Are NOT

```mermaid
flowchart LR
    R["Creation requirement"] -->|"One named way to construct"| S["Static factory method"]
    R -->|"One key selects a constructor"| C["Simple factory"]
    R -->|"One object already available"| D["Constructor injection"]
```
1. **Creation requirement** starts with what the caller needs, without assuming that either pattern is required.
2. If you need **One named way to construct**, a **Static factory method** gives callers a readable name for an alternative to calling a constructor directly.
3. If **One key selects a constructor**, a **Simple factory** can put that selection in a single place without introducing an inherited workflow or a product family.
4. If **One object already available** meets the need, **Constructor injection** gives it directly to the consumer without an extra creation interface.

### Not Every Static Factory Method

`List.of("NORTHSTAR", "HARBOR_POINT")` is a static factory method: a named static method that returns an object. There is no creator object whose subclass supplies the implementation at run time. Factory Method, the pattern taught here, uses an overridable creation method. In this lesson the creator's shared operation calls it, but a client can also call it directly. A method name beginning with `create` cannot tell you which design you have.

### Not a Requirement to Remove Every Switch

A *simple factory* can use a `switch` to select and return one concrete product. That is a reasonable solution when a small, explicit set of keys maps to constructors and nothing else varies with the choice. The router in this lesson uses the same kind of explicit selection, but it selects a configured workflow rather than constructing individual products. Moving a switch into application wiring can help; scattering equivalent switches across pricing and labeling does not.

### Not a Substitute for Passing a Dependency

If pricing is the entire feature and the caller already has a quoter, pass it in. You only need a creation hook if that creation decision belongs inside the operation, not because all dependencies ought to come from factories.

```java
package com.example.shipping;

final class InjectedRatePreview {
    private final RateQuoter quoter;

    InjectedRatePreview(RateQuoter quoter) {
        this.quoter = quoter;
    }

    RateQuote preview(Shipment shipment, long limitCents) {
        if (limitCents < 0) {
            throw new IllegalArgumentException("Price limit must not be negative");
        }
        RateQuote quote = quoter.quote(shipment); // Use the supplied product directly.
        quote.requireWithin(limitCents);
        return quote;
    }
}
```

**Key points**
- A static factory method is a named construction API, not a subclass extension point.
- A centralized switch is often the simplest way to select among a known set of choices.
- Inject a product directly when the consumer has no reason to control its creation.

## Putting It All Together

Wire the carriers at the program boundary and try the same parcel on both paths. A 1,000-cent cap accepts either quote. Both the preview and the full workflow apply the cap, but the preview uses Factory Method to obtain one product, while the full workflow uses Abstract Factory to keep the two products compatible.

```mermaid
flowchart TD
    Demo["ShippingDemo"] --> Preview["NorthstarRatePreview"]
    Demo --> Router["CarrierShippingRouter"]
    Preview --> Quote["Northstar quote"]
    Router --> NS["Northstar workflow"]
    Router --> HP["HarborPoint workflow"]
    NS --> NL["Northstar label"]
    HP --> HL["HarborPoint label"]
```
1. **ShippingDemo** assembles the objects and runs both paths for parcel `P-17` with a cap of 1,000 cents.
2. **NorthstarRatePreview** obtains its quoter through its override. The inherited operation returns the **Northstar quote** for 875 cents.
3. **CarrierShippingRouter** receives a carrier selection for each shipping call. It sends `NORTHSTAR` to the **Northstar workflow** and `HARBOR_POINT` to the **HarborPoint workflow**.
4. The **Northstar workflow** gets its own quote and uses its matching issuer to return the **Northstar label**. The **HarborPoint workflow** does the same with HarborPoint products to return the **HarborPoint label**. Neither uses the preview quote.

```java
package com.example.shipping;

public final class ShippingDemo {
    private ShippingDemo() {}

    public static void main(String[] args) {
        Shipment shipment = new Shipment("P-17", "560001");
        long limitCents = 1_000;

        RatePreview preview = new NorthstarRatePreview();
        RateQuote quote = preview.preview(shipment, limitCents);
        System.out.printf("Preview: %s, %d cents%n", quote.reference(), quote.amountCents());

        CarrierShippingRouter router = new CarrierShippingRouter(
                new ShippingWorkflow(new NorthstarCarrierFactory()),
                new ShippingWorkflow(new HarborPointCarrierFactory()));

        for (Carrier carrier : Carrier.values()) {
            ShippingLabel label = router.ship(carrier, shipment, limitCents);
            System.out.printf("Label: %s, %s%n", label.carrier(), label.trackingCode());
        }
    }
}
```

From the directory containing the `com` source tree, compile and run:

```bash
javac -d out com/example/shipping/*.java
java -cp out com.example.shipping.ShippingDemo
```

```text
Preview: NS-Q-P-17, 875 cents
Label: Northstar, NS-L-P-17
Label: HarborPoint, HP-L-P-17
```

The same exercise gives you useful test cases. Run the shipping flow for each carrier to catch mismatched products in the wiring. For a rejection test, use a cap of 800 cents: Northstar must stop and HarborPoint can proceed. Check that the rejected path does not call `issue`, not just that it throws. That is the behavior that protects money when the stand-ins become real clients.

Finally, consider the next change before choosing a pattern. Adding a third carrier to this design adds a quoter, an issuer, a factory, and a route; the pricing guard stays untouched. Adding returns as a required product changes the factory interface and every carrier implementation. If some carriers cannot issue returns, a separate capability interface may fit better than forcing every factory to throw for a method it cannot support. Abstract Factory pays off when you expect to add families more often than you add required product types.

**Key points**
- Keep concrete factory selection in application wiring or at a validated request boundary.
- Test both the compatibility of each family and the point where a rejected quote stops side effects.
- Use Factory Method for variation inside an inherited operation, Abstract Factory for matching products, and direct injection when creation need not vary inside the consumer.
