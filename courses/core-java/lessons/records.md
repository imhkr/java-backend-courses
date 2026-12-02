# Records

A checkout service asks for a shipping quote. It passes the destination postal code and a list of parcel IDs to a pricing service. The pricing service stores the result so a customer who refreshes checkout can reuse the same quote.

Then checkout removes a parcel from the list it passed in. The pricing service still holds a reference to that list. The request it used to store the quote now describes a different shipment, and a lookup for the original shipment can miss.

You can fix that with a regular class. But now you own the constructor, the accessors that return each value, and the rules that say when two requests are equal. Someone adding a component six months later has to remember to update those rules, too.

A record lets you declare which values describe the request in one place. You still decide what counts as valid input and whether to retain or copy it. Once the constructor takes a stable copy, checkout can keep editing its list without changing the request already handed to pricing.

**A record is a final Java class whose header declares the values it stores and from which Java derives its constructor, accessors, and default equality, hashing, and text representation.**

## Make the State Explicit

The values named in a record header are its *components*. A component has a type and a name, and Java stores its value in a private final field. For a reference component, `final` fixes which object the field refers to; it does not freeze that object. That distinction is why the parcel list deserves more attention than the postal code.

```mermaid
flowchart LR
    A["Checkout form"] --> B["Quote request"]
    B --> C["Pricing service"]
    C --> D["Shipping rate"]
```

1. **Checkout form** collects a postal code and parcel IDs. Those values can still change while the customer edits the form.
2. **Quote request** captures the values for one pricing decision. It should represent the shipment at the time of submission, not whatever the form contains later.
3. **Pricing service** reads the **Quote request** and uses its values to select a rate.
4. **Shipping rate** carries the result back. The example uses a service code and a price in cents in a single, agreed currency.

Start with the smaller of the two records. Save each public type in this lesson in a file named after the type, under `src/com/example/shipping/`.

```java
package com.example.shipping;

public record ShippingRate(String serviceCode, long cents) {
}
```

`new ShippingRate("GROUND", 795L)` calls the *canonical constructor*, the constructor whose parameters match the component types in header order. `serviceCode()` returns `"GROUND"` and `cents()` returns `795L`. These methods are *accessors*: they read component values, and their names are the component names, not `getServiceCode()` and `getCents()`.

Two separately constructed `ShippingRate` instances with `"GROUND"` and `795L` compare equal with `equals`, even though `==` compares their references and returns `false`. The default `hashCode` produces the same integer for equal records, which lets a hash-based collection find an entry using an equivalent key. An equal hash alone does not imply equality. The default `toString` includes the record name and component names and values; it is useful for reading a value in a debugger, not as a format for another program to parse.

The empty body works here because the example adds no validation. It does not mean records reject nulls, negative prices, or unknown service codes by default. If your service promises those constraints, write them into the constructor. The header specifies what the value contains, not what your business accepts.

**Key points**
- A record header declares named components; the standard accessor for `cents` is `cents()`.
- Default equality compares values within the same record type; `==` still compares references.
- A final component field does not freeze an object it references.

## Build a Request That Keeps Its Promises

A *snapshot* captures values at a point in time without continuing to follow later edits to the source. Here, the request must keep its postal code and ordered list of parcel IDs stable after construction. The sample accepts a five-digit postal code, strips surrounding whitespace, and rejects an empty list or blank IDs. It does not check whether the postal code exists or whether the caller owns the parcels.

```mermaid
flowchart TD
    A["Constructor arguments"] --> B["Normalize and validate postal code"]
    B -->|Accepted| C["Copy and validate parcel IDs"]
    B -->|Rejected| E["Throw exception"]
    C -->|Accepted| D["Assign fields"]
    C -->|Rejected| E
```

1. **Constructor arguments** supplies the postal code and the caller's list. Neither is yet a component of a successfully constructed request.
2. **Normalize and validate postal code** strips surrounding whitespace and checks for five ASCII digits. Accepted input moves to **Copy and validate parcel IDs**; a null or malformed code goes to **Throw exception**.
3. **Copy and validate parcel IDs** captures the list and checks the captured values. An accepted snapshot moves to **Assign fields**; a null list, a null element, an empty list, or a blank ID goes to **Throw exception**.
4. **Assign fields** stores the normalized code and the validated snapshot. **Throw exception** ends construction instead, so the `new` expression does not return a request.

```java
package com.example.shipping;

import java.util.List;
import java.util.Objects;
import java.util.regex.Pattern;

public record QuoteRequest(String postalCode, List<String> parcelIds) {
    private static final Pattern FIVE_ASCII_DIGITS = Pattern.compile("[0-9]{5}");

    public QuoteRequest {
        postalCode = Objects.requireNonNull(postalCode, "postalCode").strip();
        if (!FIVE_ASCII_DIGITS.matcher(postalCode).matches()) {
            throw new IllegalArgumentException("Expected a five-digit postal code");
        }

        parcelIds = List.copyOf(Objects.requireNonNull(parcelIds, "parcelIds")); // Keep a snapshot, not the caller's list.
        if (parcelIds.isEmpty()) {
            throw new IllegalArgumentException("Expected at least one parcel ID");
        }
        for (String parcelId : parcelIds) {
            if (parcelId.isBlank()) {
                throw new IllegalArgumentException("Parcel IDs must not be blank");
            }
        }
    }

    public int parcelCount() {
        return parcelIds.size();
    }
}
```

`public QuoteRequest { ... }` is a *compact canonical constructor*. Java supplies parameters named `postalCode` and `parcelIds` from the header. The assignments in the body replace those parameters, not the fields. If the body completes normally, Java assigns the final parameter values to the corresponding fields. You cannot write `this.postalCode = postalCode` inside the compact form. If you choose the full canonical form with an explicit parameter list instead, you write the field assignments yourself.

`List.copyOf` produces an unmodifiable list in the source's iteration order and rejects null elements. It does not promise to allocate a new list if the source is already a suitable unmodifiable list. What matters is that later changes to the caller's list do not affect the result. A read-only wrapper around a mutable list would not give you that guarantee. The copy is shallow: it keeps the element references. That is sufficient here because the elements are strings, whose contents cannot change.

The constructor checks the copy it will actually store, rather than checking one list and retaining another. This is not a way to take a consistent snapshot of a list another thread is changing at the same time. The caller must supply a list that is safe to read during the copy. Once construction completes, `parcelIds()` can return the stored list directly: callers cannot change its membership or mutate its strings.

Normalize at construction, not in an accessor. If `" 02139 "` and `"02139"` are the same destination in this application, store the same code for both. Otherwise an accessor might display the same value for two requests while default equality still sees different stored values. A useful check is to reconstruct a record from its accessors and confirm that the result compares equal to the original.

**Key points**
- A compact canonical constructor validates or replaces parameters before Java assigns the fields.
- Copy mutable input before retaining it, and validate the snapshot you actually store.
- Normalize stored values so accessors and equality agree about what the record represents.

## Under the Hood

A record declaration gives the compiler enough information to produce an ordinary class file with a particular shape. Java does not wait until your first request to discover the components or create their accessors. The compiler does that work before the application runs. The JVM then loads the class and executes its constructor and methods.

With Java 25 `javac`, `ShippingRate` compiles to a final class that extends `java.lang.Record`. The class file contains private final fields, a canonical constructor, and public accessor methods. It also contains a class-file `Record` attribute, a description of the components in header order. That description is distinct from the fields. It lets Java's reflection API inspect the declared components without guessing which fields and methods belong to them.

The compiler also emits `equals`, `hashCode`, and `toString` when you do not declare them yourself. Their bodies use `invokedynamic`, a JVM instruction that runs a target linked for that particular instruction. `javac` records `java.lang.runtime.ObjectMethods.bootstrap` as the bootstrap method that links those targets. It supplies the record class, component names, and method handles that read the component fields. A *method handle* is a typed reference to an operation; here the operations include reading `serviceCode` and `cents` directly.

```mermaid
sequenceDiagram
    participant C as Caller
    participant J as JVM
    participant R as ShippingRate
    participant O as ObjectMethods
    C->>J: Execute new ShippingRate
    J->>R: Invoke canonical constructor
    R-->>J: Finish constructor
    J-->>C: Yield initialized reference
    C->>R: Call cents
    R-->>C: Return field value
    C->>R: Call equals
    R->>J: Reach invokedynamic
    J->>O: Link site if not linked
    O-->>J: Supply call site
    J-->>R: Yield comparison result
    R-->>C: Return equality result
```

1. **Caller** evaluates `new ShippingRate("GROUND", 795L)`. The **JVM** provides storage for the object and invokes the canonical constructor on **ShippingRate**.
2. **ShippingRate** calls the `java.lang.Record` constructor and assigns the two fields. The constructor finishes without returning a value. The **JVM** continues the `new` expression, which yields the initialized reference to **Caller**.
3. **Caller** invokes `cents()` on **ShippingRate**. The accessor reads the `cents` field and returns the `long`. This is an ordinary field read, not reflection or a lookup by name.
4. **Caller** invokes `equals` on **ShippingRate**. The generated method reaches an `invokedynamic` instruction. When the **JVM** links that site, it asks **ObjectMethods** to provide a call site pointing to a suitable comparison target.
5. **ObjectMethods** supplies the call site. The **JVM** runs the linked target, whose result becomes the result of the instruction in **ShippingRate**. Later executions can use the linked target without repeating the linkage.
6. **ShippingRate** returns that boolean to **Caller**. Another `ShippingRate` with the same values can compare equal; a different record type cannot, even if its components look identical.

The constructor, accessor, and comparison do not hand work to another thread. In the default comparison for `ShippingRate`, the service code is compared according to `String` equality and the two `long` values are compared by value. Because the generated methods read the fields directly, replacing an accessor does not change how those methods see the stored state. The `hashCode` and `toString` sites are separate from the `equals` site: exercising one does not require executing the others.

Compilation is also distinct from class initialization. For example, `javac` puts the code for the static `FIVE_ASCII_DIGITS` field in `QuoteRequest`'s class initialization code. The pattern is compiled when that class initializes, before its first instance is created, not each time a request is constructed. The list snapshot and input checks, in contrast, run for each construction. No application startup scan is needed for any of this.

### See It Yourself

The following program uses *reflection*, Java's API for inspecting loaded types, to read the component descriptions. For a record class, `Class.getRecordComponents()` returns an array of `RecordComponent` objects in declaration order. For a non-record type, it returns `null`. Each object can tell you the name of its component and identify the corresponding accessor.

```java
package com.example.shipping;

import java.lang.reflect.RecordComponent;

public final class InspectShippingRate {
    public static void main(String[] args) {
        Class<ShippingRate> rateType = ShippingRate.class;
        System.out.println(rateType.isRecord());

        for (RecordComponent component : rateType.getRecordComponents()) {
            System.out.println(component.getName() + " -> " + component.getAccessor().getName());
        }
    }
}
```

Use the JDK 25 tools to compile those two files, inspect the compiled class, and run the reflection example:

```bash
mkdir -p out
javac --release 25 -d out \
  src/com/example/shipping/ShippingRate.java \
  src/com/example/shipping/InspectShippingRate.java
javap -classpath out -p -c -v com.example.shipping.ShippingRate
java -cp out com.example.shipping.InspectShippingRate
```

In `javap`, find `putfield` in the constructor, `getfield` in `cents()`, and `invokedynamic` in `equals`. Then find the record components in the `Record` attribute and the link to `ObjectMethods.bootstrap` in `BootstrapMethods`. The reflection program prints `true`, then `serviceCode -> serviceCode` and `cents -> cents`. `javap` shows what was emitted; the program shows what loaded code can discover from the component descriptions.

**Key points**
- `javac` emits fields, methods, and component metadata before the application starts.
- The generated methods use linked call sites; a simple accessor reads its field directly.
- Default equality operates on stored component values, not on the results of custom accessors.

## Where Records Fail in Production

The first failure is sharing a mutable value with the caller, also called *aliasing*. If two parts of the program hold references to the same list, either can observe the other's edits. With a record used as a map key, that can change the equality or hash result after insertion. A `HashMap` uses the lookup key's hash to narrow the search and equality to identify a match. It does not reorganize existing entries when someone mutates a key. Do not depend on a particular lookup result after such a change.

```mermaid
flowchart TD
    A["Caller owns mutable list"] --> B["Key retains caller list"]
    A --> C["Key retains snapshot"]
    B --> D["Caller edits original list"]
    C --> G["Caller edits original list"]
    D --> E["Shared key state changes"]
    G --> F["Snapshot key state stays fixed"]
```

1. **Caller owns mutable list** starts with a list the checkout code is free to edit. The arrows show two choices for the key's constructor.
2. **Key retains caller list** means both the key and the caller refer to the same object. **Key retains snapshot** means the key stores an unmodifiable list whose contents do not follow edits to the original.
3. **Caller edits original list** is the same action on either path. Whether the key sees that edit depends on which list it retained.
4. **Shared key state changes** on the first path, which invalidates the assumption that the key still describes the original request. **Snapshot key state stays fixed** on the second path because its list membership and string contents cannot change.

This version compiles and accepts the same shape of data as `QuoteRequest`, but it keeps the wrong reference:

```java
package com.example.shipping;

import java.util.List;

public record AliasedQuoteRequest(String postalCode, List<String> parcelIds) { // Retains the caller's list.
}
```

A different failure looks like successful normalization until you compare requests. In this version, reading the postal code strips whitespace, but construction still stores the original string. Rebuilding the record from its accessor can yield an unequal value. `QuoteRequest` avoids this by stripping whitespace in its canonical constructor.

```java
package com.example.shipping;

public record TrimOnRead(String postalCode) {
    @Override
    public String postalCode() {
        return postalCode.strip(); // Changes the returned value, not the stored value.
    }
}
```

Arrays have two separate traps. First, a caller can change an array's elements. Second, arrays inherit reference-based equality: two different arrays with the same bytes do not compare equal with `equals`. Copying on the way in and on the way out fixes sharing, but it does not fix equality. This version still cannot be reconstructed as an equal value from its accessor:

```java
package com.example.shipping;

public record CloningOnlyScanBytes(byte[] data) {
    public CloningOnlyScanBytes {
        data = data.clone();
    }

    @Override
    public byte[] data() {
        return data.clone(); // Closing the alias does not give the array content equality.
    }
}
```

If the component must be an array and the bytes define the value, take ownership of the copies and define equality and hashing together. This version also returns a short description instead of inviting callers to treat the text representation as payload data.

```java
package com.example.shipping;

import java.util.Arrays;
import java.util.Objects;

public record ScanBytes(byte[] data) {
    public ScanBytes {
        data = Objects.requireNonNull(data, "data").clone();
    }

    @Override
    public byte[] data() {
        return data.clone();
    }

    @Override
    public boolean equals(Object other) {
        return other instanceof ScanBytes scan && Arrays.equals(data, scan.data); // Compare contents.
    }

    @Override
    public int hashCode() {
        return Arrays.hashCode(data); // Hash the same contents used by equals.
    }

    @Override
    public String toString() {
        return "ScanBytes[length=" + data.length + "]";
    }
}
```

Run the failures side by side. The list example tests equality rather than asking a map to demonstrate a particular behavior after its key changes.

```java
package com.example.shipping;

import java.util.ArrayList;
import java.util.List;

public final class RecordPitfalls {
    public static void main(String[] args) {
        var callerIds = new ArrayList<>(List.of("P-17"));
        var shared = new AliasedQuoteRequest("02139", callerIds);
        var baseline = new AliasedQuoteRequest("02139", List.of("P-17"));
        var snapshot = new QuoteRequest("02139", callerIds);

        callerIds.add("P-18");
        System.out.println(shared.equals(baseline)); // false
        System.out.println(snapshot.parcelIds()); // [P-17]

        var trimmed = new TrimOnRead(" 02139 ");
        System.out.println(trimmed.equals(new TrimOnRead(trimmed.postalCode()))); // false

        var cloningOnly = new CloningOnlyScanBytes(new byte[] {1, 2});
        System.out.println(cloningOnly.equals(new CloningOnlyScanBytes(cloningOnly.data()))); // false

        byte[] submittedBytes = {1, 2};
        var scan = new ScanBytes(submittedBytes);
        submittedBytes[0] = 9;
        scan.data()[1] = 9; // Changes only the returned copy.
        System.out.println(scan.equals(new ScanBytes(new byte[] {1, 2}))); // true
    }
}
```

These fixes have a cost. Taking a list snapshot can require copying every element reference, and hashing the result calls the list's hash function, which walks its elements. An array clone copies the entire array, including on every call to the defensive accessor shown here. Under load, large requests multiply that work across submissions and lookups. Enforce input size limits before constructing these values. If a lookup only needs a stable shipment ID, do not make it hash a complete scan or parcel manifest.

Also decide what the application should log. Default record text can include customer data, identifiers, and large collections. The `ScanBytes` override shows one way to keep an object's description short. At a service boundary, prefer logging explicitly selected fields, such as a request identifier and `parcelCount()`, rather than dumping the whole request.

**Key points**
- While a key is stored in a hash-based map, keep its equality-relevant state and hash code stable.
- Array copies protect ownership; content-based `equals` and `hashCode` solve a different problem.
- Account for copying, hashing, and logging costs when component sizes vary with input.

## What Records Are NOT

```mermaid
flowchart TD
    A["What must the type promise?"] --> B["Stable nested values"]
    A --> C["Updates to the same object"]
    A --> D["Interchange with another type"]
    B --> E["Choose or copy components"]
    C --> F["Use a regular class"]
    D --> G["Map explicitly"]
```

1. **What must the type promise?** is the design question. A short declaration is useful only if the type's behavior still fits the job.
2. **Stable nested values** leads to **Choose or copy components**. The record's final fields do not prevent changes inside the values they reference.
3. **Updates to the same object** leads to **Use a regular class**. If callers need one object to keep its identity while its state changes, a record's fixed components are the wrong fit.
4. **Interchange with another type** leads to **Map explicitly**. Two types with the same component names and types still represent different Java types.

### Not Deeply Immutable by Default

*Deep immutability* means the reachable state cannot change, not just the outer fields. `QuoteRequest` achieves that for its data by pairing an unmodifiable list with immutable strings. `List.copyOf` would not be sufficient for a list of mutable parcel objects: it can fix list membership while a nested parcel's weight still changes. Decide which nested values the request actually needs, then capture those values rather than retaining the editable objects.

### Not Objects That Change in Place

A record works well for one price at one moment. It is a poor fit for an editor whose callers share one instance and expect to see each change. Keep the editable state in a regular class and hand other parts of the program a record when they need the current value. Likewise, a record can carry data read from a persistence entity, but it cannot itself be a Jakarta Persistence entity.

```java
package com.example.shipping;

public final class RateEditor {
    private final String serviceCode;
    private long cents;

    public RateEditor(String serviceCode, long cents) {
        this.serviceCode = serviceCode;
        this.cents = cents;
    }

    public void updateCents(long cents) {
        this.cents = cents;
    }

    public ShippingRate snapshot() {
        return new ShippingRate(serviceCode, cents); // Later edits do not change an earlier snapshot.
    }
}
```

### Not Interchangeable Tuples

A tuple groups values by position. A record is a *nominal type*: its declared type matters, not just the shape of its fields. A `PartnerRate` and a `ShippingRate` can carry the same code and cents without being equal or assignable to one another. The explicit mapping is the place to check assumptions about units or business meaning. This example copies values only because the two sides agree on both.

```java
package com.example.shipping;

public record PartnerRate(String serviceCode, long cents) {
    public ShippingRate toShippingRate() {
        return new ShippingRate(serviceCode, cents);
    }
}
```

The header is part of the public contract. Adding a component changes the canonical constructor and, by default, what equality considers. Renaming a component changes its accessor. If independent clients rely on a particular data format, maintain that contract explicitly rather than assuming any edit to the record header is harmless.

**Key points**
- Deep immutability depends on the component objects and their contents.
- Use a regular class for state that must change in place; publish records as snapshots when useful.
- Matching headers do not make two record types interchangeable.

## Putting It All Together

Return to the checkout problem. Store a rate for a request that has an extra space around the postal code, then edit the caller's parcel list. An independently constructed request with the original parcel order should still find the rate. A request with reversed parcel order should not: the example uses a `List`, and list equality compares elements in order.

```mermaid
flowchart LR
    A["Original submission"] --> B["Stored request snapshot"]
    B --> C["Rate map"]
    D["Equivalent submission"] --> C
    E["Reordered submission"] --> C
    C -->|"Equivalent key"| F["Stored rate"]
    C -->|"Different key"| G["No match"]
```

1. **Original submission** supplies a postal code with whitespace and a mutable list. The constructor turns it into **Stored request snapshot** by normalizing the code and keeping an unmodifiable copy of the list.
2. **Stored request snapshot** becomes the key in **Rate map**. Later edits to the submitted list cannot change that key.
3. **Equivalent submission** supplies the normalized code and the same IDs in the same order. **Rate map** identifies an equivalent key and returns **Stored rate**.
4. **Reordered submission** supplies the same IDs in reverse order. **Rate map** treats it as a different key and returns **No match**.

```java
package com.example.shipping;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

public final class QuoteDemo {
    public static void main(String[] args) {
        var submittedIds = new ArrayList<>(List.of("P-17", "P-18"));
        var original = new QuoteRequest(" 02139 ", submittedIds);

        Map<QuoteRequest, ShippingRate> rates = new HashMap<>();
        rates.put(original, new ShippingRate("GROUND", 795L));
        submittedIds.clear(); // Checkout edits its own list after the quote is stored.

        var equivalent = new QuoteRequest("02139", List.of("P-17", "P-18"));
        ShippingRate match = rates.get(equivalent);
        if (match == null) {
            throw new IllegalStateException("Expected the quote for an equivalent request");
        }
        System.out.println(match.serviceCode() + " " + match.cents() + " cents");

        var reordered = new QuoteRequest("02139", List.of("P-18", "P-17"));
        System.out.println(rates.containsKey(reordered));
    }
}
```

```bash
mkdir -p out
javac --release 25 -d out src/com/example/shipping/*.java
java -cp out com.example.shipping.QuoteDemo
```

```text
GROUND 795 cents
false
```

The two output lines pin down different decisions. The first proves that postal-code normalization and list ownership survive the handoff. The second makes order part of the contract. If pricing instead treats parcel order as irrelevant, change the representation deliberately and test what should happen with repeated IDs. Do not fix a miss by sorting on just one side of the lookup.

The local map demonstrates equality, not a production cache. A real quote can expire or depend on other inputs, such as the origin, parcel weight, or a rate revision. Include all values that affect reuse in the key, or choose a narrower scope in which omitted values cannot change. Separately, set a policy for when entries expire or are removed to bound memory use, and use a store appropriate for concurrent access if requests share it. A record makes the key easy to read; it does not decide when a stored quote remains valid.

**Key points**
- Verify that equivalent requests match, source edits do not affect stored keys, and meaningful differences miss.
- Choose component types and normalization rules that reflect how the business compares requests.
- A stable record key is necessary for this lookup; it is not a cache policy.
