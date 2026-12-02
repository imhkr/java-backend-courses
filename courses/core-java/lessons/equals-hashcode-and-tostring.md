# equals, hashCode and toString

A warehouse scanner reports that a label was printed for carrier `NORTH`, tracking number `T-1042`. The Java application saves `LABEL_PRINTED` in a map. A map stores a value under a key so you can retrieve the value by supplying that key later.

Another message arrives with the same carrier and tracking number. The application builds a new key from those fields, but the lookup returns `null`. The shipping screen shows `UNKNOWN` even though the first message was processed.

The two keys are separate objects. A reference is how Java code points to an object. The key class uses Java's default rule, which asks whether both references point to the very same object. The warehouse needs a different rule: do both keys describe the same shipment?

Once the key class compares the carrier and tracking number in `equals` and returns matching hash codes for equal keys, either message can find the saved status. The team can also print the key to diagnose a routing problem without showing the tracking number.

**In Java, `equals` decides whether objects count as the same value, `hashCode` returns an integer that helps hash-based collections find that value, and `toString` returns text that describes the object.**

## Decide What Makes Two Keys Equal

A tracking number is unique within a carrier in this application, not across carriers. Both `NORTH` and `SOUTH` can issue `T-1042`. Use the pair to identify a shipment. Leave out the scanner ID and status: they can change from one report to the next without changing which shipment the report describes.

```mermaid
flowchart TD
    First["First scan"] --> Pair["NORTH and T-1042"]
    Second["Second scan"] --> Pair
    Pair --> Status["One shipment status"]
```
1. `First scan` supplies `NORTH and T-1042` when the application stores the status.
2. `Second scan` supplies the same `NORTH and T-1042` even though the application builds a separate key object.
3. The matching pair leads to `One shipment status`. The application wants the second key to find the first entry, not create another one.

Every Java class inherits methods from `Object`. For object references, `==` is true when both point to the same object or both are `null`. The inherited `Object.equals` uses the same object-identity test for its non-null receiver. *Value equality* asks a different question: do the objects match according to the rules of their class?

`HashMap` is a map that uses a key's hash code to narrow its search and equality to recognize a matching key. It does not inspect the key's fields to work out what they mean. This first class stores both shipment fields but inherits both methods from `Object`.

```java
package com.example.shipping;

import java.util.HashMap;

public final class IdentityShipmentKey {
    private final String carrier;
    private final String trackingNumber;

    public IdentityShipmentKey(String carrier, String trackingNumber) {
        this.carrier = carrier;
        this.trackingNumber = trackingNumber;
    }

    public static void main(String[] args) {
        var scanned = new IdentityShipmentKey("NORTH", "T-1042");
        var lookup = new IdentityShipmentKey("NORTH", "T-1042");
        var statuses = new HashMap<IdentityShipmentKey, String>();
        statuses.put(scanned, "LABEL_PRINTED");

        System.out.println(statuses.get(scanned)); // LABEL_PRINTED
        System.out.println(statuses.get(lookup));  // Wrong for this application: null.
        statuses.put(lookup, "LABEL_PRINTED");
        System.out.println(statuses.size());       // 2
    }
}
```

Replacing an inherited method is called *overriding*. An `equals` override must follow a contract, a set of rules that callers can rely on. Among non-null objects, equality is *reflexive* (an object equals itself), *symmetric* (swapping the operands does not change the answer), and *transitive* (if `first` equals `second` and `second` equals `third`, then `first` equals `third`). Its answer must remain consistent while the information it uses stays the same. A non-null object must not equal `null`.

The hash rule goes one way: **equal objects must return equal hash codes**. Unequal objects may return the same hash, which is called a *collision*. A hash is a search shortcut, not a verdict. An object's hash must stay consistent during an execution while the information used in equality stays the same.

**Key points**
- Choose what identifies the value before writing either method.
- `==` tests reference identity; an `equals` override can test value equality.
- Equal objects must hash alike, but matching hashes do not prove equality.

## Implement the Three Methods

A `final` class cannot be extended. Use one here so every `ShipmentKey` follows the same equality rule. Its carrier is an `enum`, a type with a fixed set of named values. Its tracking number is a `String`, whose contents cannot change. Both fields are required, and the `final` fields cannot be reassigned after construction.

```java
package com.example.shipping;

import java.util.Objects;

public final class ShipmentKey {
    public enum Carrier {
        NORTH, SOUTH
    }

    private final Carrier carrier;
    private final String trackingNumber;

    public ShipmentKey(Carrier carrier, String trackingNumber) {
        this.carrier = Objects.requireNonNull(carrier, "carrier");
        this.trackingNumber = Objects.requireNonNull(trackingNumber, "trackingNumber");
    }

    @Override
    public boolean equals(Object other) {
        if (this == other) {
            return true;
        }
        if (!(other instanceof ShipmentKey that)) {
            return false;
        }
        return carrier == that.carrier
                && trackingNumber.equals(that.trackingNumber);
    }

    @Override
    public int hashCode() {
        return 31 * carrier.hashCode() + trackingNumber.hashCode();
    }

    @Override
    public String toString() {
        return "ShipmentKey[carrier=" + carrier + ", trackingNumber=<redacted>]";
    }
}
```

```mermaid
flowchart TD
    Start["Enter equals"] --> Same["Same reference"]
    Same -->|"Yes"| True["Return true"]
    Same -->|"No"| Type["Other is a ShipmentKey"]
    Type -->|"No"| False["Return false"]
    Type -->|"Yes"| Fields["Both fields match"]
    Fields -->|"Yes"| True
    Fields -->|"No"| False
```
1. `Enter equals` leads to `Same reference`. If the two references point to one object, `Return true` without comparing fields.
2. Otherwise, `Other is a ShipmentKey` checks whether the comparison makes sense. An unrelated type or `null` leads to `Return false`.
3. If the type matches, `Both fields match` compares the carrier and tracking number. Matching both leads to `Return true`; a difference in either leads to `Return false`.

Keep the parameter type `Object`. Writing `equals(ShipmentKey)` creates an *overload*, a method with the same name but a different parameter list. A call through `Object.equals(Object)` will not use it. `@Override` makes the compiler catch that mistake. The `instanceof` check also gives you `that`, a reference typed as `ShipmentKey`.

An enum constant is a single instance, so the carrier comparison uses `==`. `String.equals` compares the tracking text exactly. If the carrier treats letter case as irrelevant, convert input to one agreed form before constructing the key. Both methods then use the same stored text. The multiplier `31` combines the field hashes; Java does not require that multiplier, and it does not prevent collisions.

For a field that can be `null`, `Objects.equals(first, second)` returns `true` if the references are identical, including when both are `null`. Otherwise it returns `false` if `first` is `null`, or calls `first.equals(second)` if it is not. This key rejects nulls, so a direct call is enough. A convenience implementation for the hash is:

```java
@Override
public int hashCode() {
    return Objects.hash(carrier, trackingNumber); // Same contract, different hash value.
}
```

`Objects.hash` takes a variable number of arguments. This call normally creates an argument array, and primitive inputs would also need boxing into wrapper objects. That extra work can make it slower than direct field hashing on a busy lookup path, though the JVM can sometimes eliminate allocations. Prefer the clearer version unless the cost matters; do not assume the helper and the hand-written formula return the same numbers.

An IDE can generate the methods. Lombok, a compile-time code generator, can generate them with annotations such as `@EqualsAndHashCode` and `@ToString`. In either case, review the selected fields: adding `scannerId` must not change shipment identity, and adding a credential must not make it printable. Generated code saves typing; it cannot choose the business rule.

The inherited `Object.toString` prints the class name, `@`, and the hexadecimal form of the result of `hashCode()`. That suffix is neither a memory address nor a unique object number. This override gives the operator a useful field, `carrier`, while deliberately omitting the tracking number.

**Key points**
- Use `@Override` to catch a mistaken `equals` signature.
- Review generated equality and hashing together, especially when adding fields.
- Choose diagnostic fields separately from equality fields.

## Under the Hood

The two operations to follow are inserting `scanned` and looking up `lookup`. They have equal fields but are distinct objects. This demo also shows that declaring a reference as `Object` does not stop the actual `ShipmentKey` from supplying the override at run time.

```java
package com.example.shipping;

import com.example.shipping.ShipmentKey.Carrier;
import java.util.HashMap;

public final class ShipmentKeyDemo {
    public static void main(String[] args) {
        var scanned = new ShipmentKey(Carrier.NORTH, "T-1042");
        var lookup = new ShipmentKey(Carrier.NORTH, "T-1042");
        Object reference = scanned;
        var statuses = new HashMap<ShipmentKey, String>();

        System.out.println(scanned == lookup); // false
        System.out.println(reference.equals(lookup)); // true
        statuses.put(scanned, "LABEL_PRINTED");
        System.out.println(statuses.get(lookup)); // LABEL_PRINTED
        System.out.println(lookup); // ShipmentKey[carrier=NORTH, trackingNumber=<redacted>]
    }
}
```

OpenJDK's Java 25 `HashMap` does not allocate its backing array when this constructor runs. The first insertion allocates it. A slot leads to a *bucket*, the group of entries assigned to that slot. An ordinary `HashMap.Node` holds the stored hash, key reference, value, and a link to the next node in its bucket.

```mermaid
sequenceDiagram
    participant App
    participant Map
    participant Key
    participant Table
    App->>Map: Put scanned
    Map->>Key: Hash scanned
    Key-->>Map: Raw hash
    Map->>Table: Allocate and store node
    Map-->>App: No previous value
    App->>Map: Get lookup
    Map->>Key: Hash lookup
    Key-->>Map: Same raw hash
    Map->>Table: Read selected slot
    Table-->>Map: Stored node
    Map->>Key: Compare lookup to scanned
    Key-->>Map: Equal
    Map-->>App: LABEL_PRINTED
```
1. `App` calls `Map.put` with `scanned` and `LABEL_PRINTED`. `Map` asks `Key` for the hash of `scanned`. At run time the JVM calls `ShipmentKey.hashCode`, which returns the `Raw hash`.
2. `HashMap.hash` mixes high bits into low bits using `rawHash ^ (rawHash >>> 16)`. `HashMap.putVal` allocates `Table` on this insertion and uses `(table.length - 1) & mixedHash` to select a slot. It stores the mixed hash and a reference to `scanned`, not a copy of the key. `Map` returns `No previous value` as `null`.
3. `App` calls `Map.get` with `lookup`. `HashMap.getNode` asks `Key` for that object's hash. The `Same raw hash` mixes to the same value, so `Map` reads the same slot from `Table`. `Table` is an array, not a service running on another thread.
4. `Map` reads the `Stored node`. It checks the full stored mixed hash first, then checks whether the references are identical. Here they are distinct, so `Compare lookup to scanned` calls `lookup.equals(scanned)`. The direction is why symmetry matters.
5. `Key` returns `Equal`, so `Map` returns `LABEL_PRINTED` to `App`. All these steps run on the calling thread.

A bucket can contain more than one candidate. A matching slot is not enough: the full stored hash must match before `HashMap` tests the key. If a bucket gets crowded, OpenJDK can turn it into a balanced tree. The table must have at least 64 slots for that conversion; below that size, the map tries resizing instead.

A tree bucket does **not** guarantee logarithmic lookup. For keys with the same hash, a usable ordering can direct the search down one branch. Without such a comparison, insertion can use a tie-break based on class name and object identity. A fresh lookup key can be equal to a stored key but have a different identity, so lookup cannot use that tie-break to rule out a branch. It may have to search both, visiting a number of nodes proportional to the bucket's size. A balanced tree limits its height, not how many branches the search must visit.

Printing takes a separate path. At compile time, the declared type of `lookup`, inferred as `ShipmentKey`, selects `PrintStream.println(Object)`. That overload uses `String.valueOf(Object)`, which returns `"null"` for a null reference and otherwise calls `toString` on the actual object. The overload is chosen at compile time; the override is chosen at run time. Map lookup never uses the diagnostic string.

### See It Yourself

Save `ShipmentKey` and `ShipmentKeyDemo` in files named after their classes under `src/com/example/shipping`. Compile the demo and inspect its call sites:

```bash
mkdir -p out
javac -d out src/com/example/shipping/ShipmentKey.java \
  src/com/example/shipping/ShipmentKeyDemo.java
java -cp out com.example.shipping.ShipmentKeyDemo
javap -classpath out -c com.example.shipping.ShipmentKeyDemo
```

Look for the call to `Object.equals` and the final `println` call with an `Object` parameter. In a debugger, stop at `statuses.get(lookup)`, then enable a breakpoint inside `ShipmentKey.equals` and continue. The stack shows `HashMap.getNode`; `this` is `lookup` and `other` is `scanned`. Stopping at the lookup line first avoids catching the earlier direct comparison.

**Key points**
- `HashMap` selects a bucket by hash and checks equality among candidates.
- The map stores a key reference and the insertion hash, not a key snapshot.
- A tree bucket limits height but does not guarantee a logarithmic lookup.
- Compile-time overload selection and run-time overriding are different decisions.

## Keep Equality Correct as Types Evolve

### Do not change identity after insertion

A *mutable* object is one whose state can change. It is safe to change a field that neither equality nor hashing uses. Changing a tracking number is different: the node retains the old hash even though the key now computes a new one. Even the same reference cannot rescue a lookup if the hashes differ. To correct a shipment number, remove the entry using the old key, then insert a new key. Decide what to do if the destination already exists; the two calls do not make a single indivisible update or make `HashMap` safe for concurrent writes.

A *record* is a class declared with named components. Java supplies `equals`, `hashCode`, and `toString` from those components unless you write your own. Component fields are final, but that only prevents the record from replacing its references. A `List`, an ordered collection, can still change through another reference. That is *shallow immutability*: the outer object is fixed, but objects it refers to may not be.

```mermaid
flowchart TD
    Input["Caller list"] -->|"Keep the reference"| Shared["Shared mutable list"]
    Input -->|"Copy at construction"| Snapshot["Unmodifiable snapshot"]
    Edit["Caller appends a label"] --> Shared
    Shared --> Risk["Key can compute a different hash"]
    Snapshot --> Stable["String elements keep the key stable"]
```
1. `Caller list` can enter the record through `Keep the reference`, leaving a `Shared mutable list` accessible to both the caller and the record.
2. Or `Copy at construction` gives the record an `Unmodifiable snapshot`, whose membership the caller cannot change by editing the input.
3. When `Caller appends a label`, the `Shared mutable list` changes. `Key can compute a different hash` means future lookups may compute a hash that no longer matches the one saved at insertion.
4. On the copy path, `String elements keep the key stable` because the copied membership cannot change and the strings themselves cannot change either.

```java
package com.example.shipping;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;

public final class BatchKeyDemo {
    record AliasedBatchKey(List<String> labels) {} // Wrong: retains the caller's list.

    record BatchKey(List<String> labels) {
        BatchKey {
            labels = List.copyOf(labels); // Snapshot the list before storing it.
        }
    }

    public static void main(String[] args) {
        var labels = new ArrayList<>(List.of("T-1042"));
        var aliased = new AliasedBatchKey(labels);
        var stable = new BatchKey(labels);
        var broken = new HashMap<AliasedBatchKey, String>();
        var working = new HashMap<BatchKey, String>();
        broken.put(aliased, "LABEL_PRINTED");
        working.put(stable, "LABEL_PRINTED");

        labels.add("T-1043");
        System.out.println(broken.get(aliased)); // null on Java 25
        System.out.println(broken.size()); // 1
        System.out.println(working.get(new BatchKey(List.of("T-1042")))); // LABEL_PRINTED
    }
}
```

Generated record methods use each component's equality and hash. A `List` compares elements in order using their own equality. An array uses reference equality, so two record instances containing separate arrays with identical contents do not compare equal merely because the contents match. Copying an array alone does not fix that. For content-based keys, convert it to an appropriate immutable representation or explicitly implement matching content equality and hashing.

`List.copyOf` is a *defensive copy*: the caller cannot change the record by modifying the original list. It rejects null elements and does not copy the elements themselves. With mutable elements, you still need to capture stable values for the parts their equality uses. An unmodifiable view of the caller's mutable list is not a snapshot.

### Do not extend an equality rule halfway

Suppose a base `Tracking` key accepts any `Tracking` instance and compares the tracking number. A `CarrierTracking` subclass wants the carrier to count too. The base can say it equals the subclass while the subclass refuses the base. That breaks symmetry. Trying to fix it by letting the subclass ignore carrier only when compared with the base can break transitivity instead.

```java
package com.example.shipping;

import java.util.Objects;

public final class TrackingInheritanceDemo {
    static class Tracking {
        private final String number;

        Tracking(String number) {
            this.number = Objects.requireNonNull(number);
        }

        @Override
        public boolean equals(Object other) {
            return other instanceof Tracking that && number.equals(that.number);
        }

        @Override
        public int hashCode() {
            return number.hashCode();
        }
    }

    static final class CarrierTracking extends Tracking {
        private final String carrier;

        CarrierTracking(String number, String carrier) {
            super(number);
            this.carrier = Objects.requireNonNull(carrier);
        }

        @Override
        public boolean equals(Object other) {
            if (!super.equals(other)) {
                return false;
            }
            // Wrong: ignore carrier only when the other key is a plain Tracking.
            return !(other instanceof CarrierTracking that) || carrier.equals(that.carrier);
        }
    }

    public static void main(String[] args) {
        var north = new CarrierTracking("T-1042", "NORTH");
        var plain = new Tracking("T-1042");
        var south = new CarrierTracking("T-1042", "SOUTH");
        System.out.println(north.equals(plain)); // true
        System.out.println(plain.equals(south)); // true
        System.out.println(north.equals(south)); // false
    }
}
```

If the subclass instead required `other instanceof CarrierTracking`, `north.equals(plain)` would be false while `plain.equals(north)` would still be true. Requiring the same run-time class with `getClass()` can prevent comparisons across class boundaries if both implementations honor that rule. The cost is that two objects with identical data but different run-time classes cannot be equal.

If the extra data changes what the value *means*, prefer *composition*: put one value inside another rather than making one a subtype of the other. For example, keep `ShipmentKey` final and let `ScanReport` hold it alongside a scanner ID. A caller wanting shipment identity compares the contained keys. It never needs a report and a key to pretend to be the same kind of value.

### Keep hashing aligned with equality

If `equals` ignores scanner ID but `hashCode` returns it, two scanners reporting the same shipment can produce equal keys with different hashes. Lookup can miss before `equals` is even called. Overriding only `equals` has the same kind of defect: the inherited hash does not know your new rule. Hashing fewer fields than you compare can be legal, but hashing only the carrier puts all that carrier's shipments in competition. Under load, excess collisions cost comparisons; accidental duplicate keys cost memory because the map keeps their entries reachable.

**Key points**
- Keep equality-relevant state stable for as long as an object is a key.
- A record does not make its components immutable; copy mutable input at the right depth.
- If a subtype needs a different identity rule, prefer a contained value to cross-type equality.
- Do not hash data that can differ between equal objects.

## What These Object Methods Are NOT

### Not an ordering rule

An *ordering* says whether one value comes before, after, or at the same position as another. `compareTo` supplies a type's natural ordering; a `Comparator` supplies an ordering you choose. `TreeMap` and `TreeSet` treat a comparison result of zero as a key or element match. If you want them to follow the same equality rule as `HashMap` and `HashSet`, make comparison return zero **if and only if** `equals` returns true.

```mermaid
flowchart TD
    Pair["BigDecimal 2.0 and 2.00"] --> Hash["HashMap uses equals"]
    Pair --> Tree["Natural TreeMap uses compareTo"]
    Hash --> Separate["Two entries"]
    Tree --> Replace["Second value replaces first"]
    Tree -->|"Add a scale tie-break"| Exact["Comparator keeps two entries"]
```
1. `BigDecimal 2.0 and 2.00` represent the same numerical amount with different scales, the number of fractional digits in these examples.
2. `HashMap uses equals`, and `BigDecimal.equals` considers scale as well as numerical value. The keys are unequal, so the map has `Two entries`.
3. `Natural TreeMap uses compareTo`, which compares their numerical values and returns zero. `Second value replaces first` because the map considers the keys equivalent.
4. `Add a scale tie-break` compares scale only when numerical comparison returns zero. `Comparator keeps two entries` because the two scales now produce a nonzero comparison.

```java
package com.example.shipping;

import java.math.BigDecimal;
import java.util.Comparator;
import java.util.HashMap;
import java.util.TreeMap;

public final class ShipmentWeightDemo {
    public static void main(String[] args) {
        var first = new BigDecimal("2.0");
        var second = new BigDecimal("2.00");
        var hashed = new HashMap<BigDecimal, String>();
        var natural = new TreeMap<BigDecimal, String>();
        var exact = new TreeMap<BigDecimal, String>(
                Comparator.<BigDecimal>naturalOrder()
                        .thenComparingInt(BigDecimal::scale)); // Preserve scale on numeric ties.

        hashed.put(first, "FIRST");
        hashed.put(second, "SECOND");
        natural.put(first, "FIRST");
        natural.put(second, "SECOND");
        exact.put(first, "FIRST");
        exact.put(second, "SECOND");

        System.out.println(hashed.size()); // 2
        System.out.println(natural.size()); // 1
        System.out.println(natural.get(first)); // SECOND
        System.out.println(exact.size()); // 2
    }
}
```

The natural ordering is useful if the application deliberately groups weights by numerical value. If that is the business rule, consider normalizing all weights before using them as keys so hashed and sorted collections agree. If scale is part of the value you need to preserve, use the tie-break instead.

### Not a durable identifier

A durable identifier can be stored and used later to identify the same thing. A hash can collide and need not stay the same across JVM executions. For example, the strings `"Aa"` and `"BB"` have the same `String` hash. With the same carrier, the `ShipmentKey` formula gives them the same hash too, but `equals` still distinguishes them. Persist the carrier and tracking number, not the integer used to help a map find them.

### Not a data format

`toString` is not a contract for writing files, sending messages, or reconstructing an object. Two different `NORTH` shipments intentionally print the same description. A generated record description includes its components by default, so a record containing label download credentials needs a deliberate diagnostic policy too.

```java
package com.example.shipping;

public final class LabelDiagnosticsDemo {
    record UnsafeLabelTrace(String downloadToken) {} // Generated text includes the token.

    record SafeLabelTrace(String downloadToken) {
        @Override
        public String toString() {
            return "SafeLabelTrace[downloadToken=<redacted>]";
        }
    }

    public static void main(String[] args) {
        System.out.println(new UnsafeLabelTrace("demo-only-token"));
        System.out.println(new SafeLabelTrace("demo-only-token"));
    }
}
```

A credential can grant access to whoever holds it. Redaction here protects this print path, not a log statement that prints `downloadToken` directly. Keep diagnostics short and cheap; printing a key should not fetch data or modify state.

**Key points**
- A sorted collection matches on comparison zero, not on `equals`.
- Persist identity fields, not their hash or diagnostic text.
- Review generated `toString` output for credentials and other sensitive data.

## Putting It All Together

Test what the shipping code depends on: independent keys locate one entry, updating with the second key replaces the value, and diagnostics omit the tracking number. Add a known collision to prove your checks do not mistake matching hashes for matching shipments.

```mermaid
flowchart TD
    Build["Build independent keys"] --> Contract["Check equality and hashes"]
    Contract --> Update["Look up and update one entry"]
    Update --> Collision["Keep colliding keys separate"]
    Collision --> Output["Check redacted output"]
```
1. `Build independent keys` creates three separate objects with the same shipment data.
2. `Check equality and hashes` exercises the equality contract and verifies that equal keys hash alike.
3. `Look up and update one entry` inserts with the first key and uses the second to retrieve and replace the status.
4. `Keep colliding keys separate` verifies that two keys with the same hash but different tracking numbers receive distinct entries.
5. `Check redacted output` verifies that the tracking number stays out of the description without prescribing its exact punctuation.

```java
package com.example.shipping;

import com.example.shipping.ShipmentKey.Carrier;
import java.util.HashMap;

public final class ShipmentKeyChecks {
    public static void main(String[] args) {
        var first = new ShipmentKey(Carrier.NORTH, "T-1042");
        var second = new ShipmentKey(Carrier.NORTH, "T-1042");
        var third = new ShipmentKey(Carrier.NORTH, "T-1042");
        require(first != second && first.equals(first), "Distinct keys and reflexivity");
        require(first.equals(second) && second.equals(first), "Symmetry");
        require(second.equals(third) && first.equals(third), "Transitivity");
        require(!first.equals(null), "Null is not a shipment key");
        require(!first.equals(new ShipmentKey(Carrier.SOUTH, "T-1042")), "Carrier matters");
        require(first.hashCode() == second.hashCode(), "Equal keys must hash alike");

        var statuses = new HashMap<ShipmentKey, String>();
        statuses.put(first, "LABEL_PRINTED");
        require("LABEL_PRINTED".equals(statuses.get(second)), "Independent lookup must hit");
        statuses.put(second, "IN_TRANSIT"); // Replace the value, not the shipment identity.
        require(statuses.size() == 1, "No duplicate shipment");
        require("IN_TRANSIT".equals(statuses.get(first)), "Updated status");

        var collisionFirst = new ShipmentKey(Carrier.NORTH, "Aa");
        var collisionSecond = new ShipmentKey(Carrier.NORTH, "BB");
        require(collisionFirst.hashCode() == collisionSecond.hashCode(), "Known collision");
        statuses.put(collisionFirst, "LABEL_PRINTED");
        statuses.put(collisionSecond, "IN_TRANSIT");
        require(statuses.size() == 3, "Colliding shipments must remain distinct");
        require(!first.toString().contains("T-1042"), "Tracking number must stay private");

        System.out.println("Shipment key checks passed");
    }

    private static void require(boolean condition, String message) {
        if (!condition) {
            throw new AssertionError(message);
        }
    }
}
```

The checks throw `AssertionError` directly, so they do not need the flag that enables Java's `assert` statements. The status update demonstrates identity, not which report should win. If messages can arrive out of order, decide that separately using the report's version or another trusted ordering field. Equality gets you to the right entry; it does not decide whether to replace its value.

**Key points**
- Test equality with independently constructed objects.
- Check lookup, replacement, and collisions in the collection that will use the key.
- Test that diagnostics omit sensitive data without requiring an exact layout.
