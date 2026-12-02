# Type Erasure

A shipping service has a slot for the next shipment to label. The desk reads the shipment from the slot and prints its tracking ID. The slot is reusable: another part of the service uses the same class to hold a line of label text.

The desk declares its slot as `Slot<Shipment>`. That declaration tells the Java compiler what a call to `get()` should return and what a call to `put()` may accept. If the desk tries to put `"label pending"` into the shipment slot, the compiler rejects the call.

An older integration receives that same slot without the `Shipment` part of the declaration. Its write of `"label pending"` compiles with a warning. The write succeeds, but the desk later throws `ClassCastException` when it tries to read the value as a `Shipment`. The exception points to the reader; the bad write happened earlier in a different component.

The fix is to stop sharing the mutable slot. The integration supplies a value, the receiving code checks it, and the desk gets a fresh `Slot<Shipment>` only if the check succeeds. To see why the original write got through, you need to distinguish what the compiler checks from what the running program can check.

**Type erasure is Java’s translation of generic types to runtime representations that do not track each object’s type arguments, with the compiler inserting casts and adapter methods where needed to preserve the source-level contract.**

## One Class, Two Type Arguments

A *generic class* declares one or more type parameters: names that stand for types in its fields and methods. In `Slot<T>`, `T` is the type parameter. In `Slot<Shipment>`, `Shipment` is the *type argument*, the type supplied for `T`. The result, `Slot<Shipment>`, is a *parameterized type*. Given that type at a call site, the compiler checks `put` as accepting a `Shipment` and treats `get` as returning one.

```mermaid
flowchart LR
    S["Slot of Shipment"] --> C["Compile-time checks"]
    L["Slot of String"] --> C
    C --> R["One loaded Slot class"]
    R --> O["Two Slot objects"]
```

1. `Slot of Shipment` reaches `Compile-time checks` with `Shipment` as the expected value type. A call that passes label text to `put` is rejected.
2. `Slot of String` reaches the same `Compile-time checks` with `String` as the expected value type. The label text is valid for this slot.
3. After `Compile-time checks`, the compiled program uses `One loaded Slot class`. Java does not generate a class for shipments and another for strings.
4. That `One loaded Slot class` supplies the layout for `Two Slot objects`. Each object holds its own value; neither carries a field that records its type argument.

Define the shipment and the reusable slot in separate files. Each Java block in this lesson that declares a public type belongs in a file named after that type.

```java
package com.example.shipping;

public record Shipment(String trackingId) {}
```

```java
package com.example.shipping;

public final class Slot<T> {
    private T value;

    public Slot(T value) {
        this.value = value;
    }

    public T get() {
        return value;
    }

    public void put(T value) {
        this.value = value;
    }
}
```

```java
package com.example.shipping;

public final class ShippingDesk {
    public static String trackingId(Slot<Shipment> slot) {
        return slot.get().trackingId();
    }

    public static void main(String[] args) {
        Slot<Shipment> shipments = new Slot<>(new Shipment("S-1042"));
        Slot<String> labels = new Slot<>("label pending");

        System.out.println(shipments.getClass() == labels.getClass());
        System.out.println(trackingId(shipments));
    }
}
```

The program prints `true` and then `S-1042`. `getClass()` returns the `Class` object representing an object’s loaded class. Here both calls return the same `Class` object. The slots are still distinct objects, and the values inside them are still a `Shipment` and a `String`. Erasure does not change the runtime class of either value.

Nor does a shared runtime class make `Slot<Shipment>` assignable to `Slot<Object>`. If it did, a method accepting `Slot<Object>` could legally store any object in the shipment slot. The compiler keeps those types distinct precisely so ordinary calls cannot break the slot’s contract.

**Key points**

- A type argument tells the compiler what you may write and what you can expect to read.
- Different type arguments do not produce different loaded classes.
- Erasure does not turn the values stored in a generic object into plain `Object` instances.

## What Erasure Changes in Your Code

To understand which method calls survive compilation, you need two erasure rules. A parameterized type such as `List<Shipment>` erases to the class or interface without its type arguments, here `List`. A type parameter such as `T` erases to its leftmost *bound*, the first declared restriction on what may replace it. With no explicit bound, it erases to `Object`. That is why the compiled `Slot.get()` returns `Object`, not `Shipment`.

These rules affect the methods you can declare as well as the calls the compiler generates. An *overload* is another method with the same name but a different parameter list. Two overloads that differ only in a list’s type argument collide after erasure.

```mermaid
flowchart LR
    S["format with List of Shipment"] --> E["format with List"]
    L["format with List of String"] --> E
    E --> C["Compiler rejects overload"]
```

1. `format with List of Shipment` becomes `format with List` when the compiler erases the parameter type.
2. `format with List of String` also becomes `format with List`. The compiler cannot emit the two declarations as distinct methods in this class.
3. The shared `format with List` leads to `Compiler rejects overload`. The compiler reports the clash before the application runs.

The rejected declaration is commented out so the file still compiles. Uncomment it to see the error.

```java
package com.example.shipping;

import java.util.List;

public final class CollidingRoutes {
    public static List<String> format(List<Shipment> shipments) {
        return shipments.stream().map(Shipment::trackingId).toList();
    }

    // public static List<String> format(List<String> labels) { return labels; } // Same erasure.
}
```

The two operations mean different things: one extracts tracking IDs, and the other cleans up text. Give them names that tell the caller which operation runs. Changing only the return type does not rescue the overload; Java does not use the return type to distinguish overloads.

```java
package com.example.shipping;

import java.util.List;

public final class ShippingRoutes {
    public static List<String> trackingIds(List<Shipment> shipments) {
        return shipments.stream().map(Shipment::trackingId).toList();
    }

    public static List<String> normalizeLabels(List<String> labels) {
        return labels.stream().map(String::strip).toList();
    }
}
```

Bounds matter in public APIs for a different reason. The method below accepts a type that implements both `CharSequence` and `Comparable<T>`. The compiler checks both requirements. The erased parameter and return types are `CharSequence`, because that bound is first. The second bound still lets the method call `compareTo`; the compiler can insert a cast to `Comparable` where the compiled call needs it.

```java
package com.example.shipping;

public final class Ordering {
    public static <T extends CharSequence & Comparable<T>> T earlier(T first, T second) {
        return first.compareTo(second) <= 0 ? first : second;
    }
}
```

A JVM *method descriptor* is the class-file encoding of a method’s parameter types and return type. The descriptor for `earlier` is `(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Ljava/lang/CharSequence;`. If you swap the two interface bounds in a published library, the source may still compile, but the descriptor changes to use `Comparable`. A client compiled against the old library can fail with `NoSuchMethodError` when it calls the old descriptor against the new library. A clean build that recompiles both library and client does not catch that particular upgrade failure.

**Key points**

- A parameterized type erases to its underlying class or interface; a type parameter erases to its leftmost bound.
- Methods cannot be overloaded solely by changing a parameter’s type argument.
- Changing the leftmost bound of a public method can break callers you do not recompile.

## Under the Hood

There are two places where erasure is easiest to see. The first is a *cast at the use site*: `ShippingDesk` needs a `Shipment` even though the compiled `Slot.get()` returns `Object`. The second is a *bridge method*: a compiler-generated adapter that keeps an override callable through its erased declaration. To see the second, define a handler whose input type is a parameter.

```java
package com.example.shipping;

public interface Handler<T> {
    String handle(T event);
}
```

```java
package com.example.shipping;

public final class ShipmentHandler implements Handler<Shipment> {
    @Override
    public String handle(Shipment shipment) {
        return shipment.trackingId();
    }
}
```

```java
package com.example.shipping;

public final class Dispatch {
    public static String dispatch(Handler<Shipment> handler, Shipment shipment) {
        return handler.handle(shipment);
    }

    public static void main(String[] args) {
        System.out.println(dispatch(new ShipmentHandler(), new Shipment("S-1042")));
    }
}
```

At the source level, `ShipmentHandler.handle(Shipment)` overrides the interface method. But the compiled interface method accepts `Object`, and the explicitly declared implementation still accepts `Shipment`. Without an adapter, those are different JVM methods. The bridge gives the JVM a method with the interface descriptor and forwards to the concrete one.

```mermaid
sequenceDiagram
    participant C as Caller
    participant B as ShipmentHandler.handle(Object) bridge
    participant S as ShipmentHandler.handle(Shipment)
    C->>B: invokeinterface Handler.handle(Object) selects bridge
    B->>B: checkcast Shipment
    B->>S: invokevirtual ShipmentHandler.handle(Shipment) on same receiver
    S-->>B: Return tracking ID
    B-->>C: Return tracking ID
```

1. `Caller` executes `invokeinterface` for `Handler.handle` using the descriptor that accepts `Object`. `Handler` is the interface named in the compiled call, not a separate object or a method body that receives control.
2. Using the actual receiver, a `ShipmentHandler`, the JVM selects `Bridge` as the implementation of that descriptor. `Bridge` is a method on the same receiver, not a separate instance.
3. `Bridge` executes `checkcast` to verify that the argument can be used as a `Shipment`. A non-null value of the wrong class fails here, before the typed handler body runs.
4. `Bridge` uses `invokevirtual` to call the `ShipmentHandler` method whose descriptor accepts `Shipment`. That body reads the tracking ID.
5. `ShipmentHandler` returns the tracking ID to `Bridge`. The return type is already `String` in both descriptors, so no return cast is needed.
6. `Bridge` returns the same tracking ID to `Caller`. The call and both returns run on the calling thread.

### What the Compiler Writes

First, `javac` checks the source using the declared generic types. For the override, it substitutes `Shipment` for `T` in `Handler<Shipment>` and checks that `handle(Shipment)` matches. For the call in `ShippingDesk`, it knows that `slot.get()` has source type `Shipment`. Both checks happen before it emits the erased executable form.

Next, `javac` writes class files. The interface gets `handle(Object)` returning `String`. The implementation gets both `handle(Shipment)` and the bridge `handle(Object)`, each returning `String`. The bridge carries the class-file flags `ACC_BRIDGE` and `ACC_SYNTHETIC`, which identify it as a bridge generated by the compiler. Java source does not need to declare this second method.

`javac` also writes generic declaration information into a separate class-file attribute called `Signature`. For example, the executable descriptor of `Slot.get()` is `()Ljava/lang/Object;`, while its generic signature is `()TT;`, which describes a return of the type variable `T`. A JVM call uses the descriptor; reflection can read the generic declaration. These are two different uses of the same class file.

Finally, `javac` emits the instructions for the callers. The class file’s *constant pool* holds entries used by the instructions, including symbolic method references that identify an owner, a method name, and a descriptor. The call in `Dispatch` refers to `Handler.handle` accepting `Object`. The call to `get` in `ShippingDesk` refers to `Slot.get` returning `Object`, followed by a cast to `Shipment`.

### What the JVM Executes

When the JVM loads and links these classes, it works with those class files, not with new class definitions for each type argument. The JVM verifies that the bytecode is well-formed and follows the types used by its instructions. It does not use `Slot<Shipment>` in a generic signature to check the contents of every slot. Loading and linking can happen as classes are needed; there is no startup pass that creates a specialization for each `T`.

For the slot read, `invokevirtual` calls `Slot.get`. The returned reference goes on the *operand stack*, the current method frame’s working area for instruction inputs and results. `checkcast Shipment` checks that reference against the loaded `Shipment` type. If it succeeds, the reference is unchanged and the next call can read `trackingId()`. If it fails, the JVM throws `ClassCastException` before the accessor runs. A null reference passes the cast but fails at the subsequent method call; erasure does not add a null check.

For the interface call, the JVM resolves the symbolic interface reference and selects an implementation for the actual receiver, as the diagram shows. The adapter is already in `ShipmentHandler.class`; the JVM does not generate it on the first request. A runtime compiler may inline the bridge or remove a cast it can prove redundant, but it must preserve the observable result, including a cast failure when the value is incompatible.

### See It Yourself

With JDK 25, place the named source files under `src/com/example/shipping/`. Compile the examples, run both callers, and inspect the class files with `javap`, the JDK’s class-file disassembler.

```bash
javac --release 25 -d out \
  src/com/example/shipping/{Shipment,Slot,ShippingDesk,Ordering,Handler,ShipmentHandler,Dispatch}.java

java -cp out com.example.shipping.ShippingDesk
java -cp out com.example.shipping.Dispatch

javap -classpath out -c -s com.example.shipping.ShippingDesk com.example.shipping.Dispatch
javap -classpath out -p -v com.example.shipping.Slot com.example.shipping.ShipmentHandler
javap -classpath out -s com.example.shipping.Ordering
```

In `ShippingDesk.trackingId`, find the `checkcast` between the calls to `Slot.get` and `Shipment.trackingId`. In `Dispatch.dispatch`, find `invokeinterface` with the `Object` parameter. Then find the two `handle` methods in `ShipmentHandler`: the one accepting `Object` has the bridge flags and contains its own `checkcast`. Compare `Slot.get`’s descriptor with its `Signature` attribute to see exactly which information the executable call uses and which information remains as metadata.

**Key points**

- `javac` writes erased descriptors, casts, and bridge methods before the application starts.
- JVM calls use names and descriptors; generic signatures do not enforce collection or slot contents.
- A cast at a read site and a cast in a bridge protect different operations.

## Production Pitfalls at Untyped Boundaries

A *raw type* is a use of a generic class or interface without type arguments, such as `Slot` instead of `Slot<Shipment>`. Java permits raw types so that older code can interact with generic classes, but a raw reference can bypass checks that would apply to a parameterized reference. An *alias* is another reference to the same object. The danger is not having two variables; it is having one object that one caller can write without honoring the other caller’s type contract.

```mermaid
flowchart LR
    L["Legacy source"] --> A["Raw alias"]
    A --> P["Polluted slot"]
    P --> F["Late cast failure"]
    L --> V["Boundary check"]
    V --> N["New typed slot"]
    V --> R["Rejected input"]
```

1. In the unsafe path, `Legacy source` writes through `Raw alias`, a reference that does not name the expected argument type.
2. `Raw alias` accepts label text into `Polluted slot`, even though the desk has a `Slot<Shipment>` reference to that same object.
3. `Polluted slot` leads to `Late cast failure` when the desk reads the value and the JVM checks that it is a `Shipment`.
4. In the safer path, `Legacy source` hands a value to `Boundary check` rather than getting a writable reference to the desk’s slot.
5. If the value is a `Shipment`, `Boundary check` builds `New typed slot` under the receiving code’s ownership.
6. Otherwise, `Boundary check` produces `Rejected input` at the integration point, before the desk sees the value.

The unsafe state is called *heap pollution*: a variable with a parameterized type refers to an object that does not satisfy that type’s contract. In this case the slot’s actual class has not changed. Its contents have changed in a way a `Slot<Shipment>` caller was entitled not to expect.

```java
package com.example.shipping;

public final class UnsafeImport {
    public static void importLegacy(Slot<Shipment> shipments) {
        Slot legacy = shipments;
        legacy.put("label pending"); // Unchecked write to the same slot.
    }

    public static void main(String[] args) {
        Slot<Shipment> shipments = new Slot<>(new Shipment("S-1042"));
        importLegacy(shipments);
        System.out.println(ShippingDesk.trackingId(shipments));
    }
}
```

Compile `UnsafeImport` with `-Xlint:rawtypes,unchecked` to see both the raw declaration and the unchecked call. Run it and the exception surfaces in `ShippingDesk.trackingId`, not at `legacy.put`. In a service with a queue, that separation can put the failure in a different thread’s logs. Retrying the consumer does not fix the value; if the same bad message is retried indefinitely, it can delay other work.

At a boundary where you do not know the argument type, use `Slot<?>`: a slot of some type unknown to this code. It lets you read the value as `Object` but does not let you write an arbitrary non-null value. It is not an immutable view: another reference can still change the original slot. Read once, check the value you read, and build a new slot instead of keeping the alias.

```java
package com.example.shipping;

public final class TypedImport {
    public static Slot<Shipment> readShipment(Slot<?> external) {
        if (!(external.get() instanceof Shipment shipment)) {
            throw new IllegalArgumentException("Expected a Shipment in the import slot");
        }
        return new Slot<>(shipment); // Do not retain the external slot.
    }
}
```

This check rejects both null and values of the wrong class. It does not validate business rules such as whether the tracking ID is nonempty. In a production adapter, report the source and failed field or position, not necessarily the full payload. Keep raw-type and unchecked warnings visible in builds so a new bypass is reviewed where it is introduced, not diagnosed after deployment.

**Key points**

- A raw alias can corrupt a typed object without failing at the write.
- `Slot<?>` permits inspection without granting arbitrary writes through that reference.
- Validate at ingress, then hand off an object whose contents you control.

## What Type Erasure Is NOT

```mermaid
flowchart LR
    D["Field declaration"] --> M["Signature metadata"]
    M --> R["Reflection result"]
    O["Slot object"] --> C["Runtime class"]
    A["Shipment array"] --> T["Runtime component type"]
```

1. A `Field declaration` such as `Slot<Shipment>` can supply `Signature metadata` that records the declared argument.
2. `Signature metadata` yields a `Reflection result` describing the field’s declaration. Reading it does not inspect or validate any value assigned to that field.
3. A `Slot object` supplies its `Runtime class`, which is `Slot` whether the code created the object for shipments or label text.
4. A `Shipment array` also carries a `Runtime component type`, `Shipment`. The JVM can use that information when a caller stores a value in the array.

### Loss of All Generic Metadata

*Reflection* is the Java API for inspecting loaded declarations. A `Field` describes a field; `getType()` returns its runtime class, while `getGenericType()` can describe its declared generic type. A `ParameterizedType` is the reflection representation of a type such as `Slot<Shipment>`.

```java
package com.example.shipping;

import java.lang.reflect.Field;
import java.lang.reflect.ParameterizedType;

public final class TypeMetadata {
    private Slot<Shipment> pending;

    public static void main(String[] args) throws NoSuchFieldException {
        Field field = TypeMetadata.class.getDeclaredField("pending");
        System.out.println(field.getType() == Slot.class);

        if (field.getGenericType() instanceof ParameterizedType declared) {
            System.out.println(declared.getActualTypeArguments()[0] == Shipment.class);
        }
    }
}
```

Both lines print `true`. The example never creates a `TypeMetadata` object or reads a slot. It inspects the field declaration, which explains why reflection can recover `Shipment` in this case but cannot ask an arbitrary `Slot` object which type argument was used to create it.

### A Runtime Test of Type Arguments

A *reifiable type* is one whose type information is fully available at runtime. `Shipment` and `Slot<?>` are reifiable; `Slot<Shipment>` is not. From an arbitrary `Object`, an `instanceof` test can establish that the object is a `Slot<?>`. It cannot establish that the slot was declared with `Shipment` as its argument.

```java
package com.example.shipping;

public final class SlotChecks {
    public static boolean holdsShipment(Object input) {
        // return input instanceof Slot<Shipment>; // Cannot test that argument from Object.
        return input instanceof Slot<?> slot && slot.get() instanceof Shipment;
    }
}
```

The working method checks two facts: the input is a slot, and the value read from it is a shipment. Neither fact justifies an unchecked cast of the slot to `Slot<Shipment>`. The next read could see a different value if someone else owns a writable alias. If you need a typed result, use the checked value itself, as `TypedImport` does.

### The Rule Arrays Follow

An array retains its component type at runtime. Java lets you refer to a `Shipment[]` as an `Object[]`, so the compiler permits the following assignment through `alias`. The JVM rejects it at the write with `ArrayStoreException`, because the actual array still requires `Shipment` references.

```java
package com.example.shipping;

import java.util.ArrayList;
import java.util.List;

public final class ArrayComparison {
    public static void failsAtTheWrite() {
        Object[] alias = new Shipment[1];
        alias[0] = "label pending"; // The runtime component type is Shipment.
    }

    public static List<Slot<Shipment>> typedSlots(Shipment shipment) {
        // Slot<Shipment>[] slots = new Slot<Shipment>[1]; // Non-reifiable component.
        List<Slot<Shipment>> slots = new ArrayList<>();
        slots.add(new Slot<>(shipment));
        return slots;
    }
}
```

This difference explains why Java rejects direct creation of a `Slot<Shipment>[]`. An array store check could tell whether a value was a `Slot`, but it could not distinguish a shipment slot from a string slot. A `List<Slot<Shipment>>` expresses the intended collection through compile-time checks without promising a runtime check the JVM cannot perform.

**Key points**

- Reflection can recover a type argument from a declaration, not from an arbitrary generic object.
- Checking one value in a mutable slot does not verify the slot’s type argument.
- Arrays check their component type on writes; generic collections rely on compile-time checks unless you add runtime validation.

## Putting It All Together

The shipping service eventually imports a batch rather than one value. The older integration provides a `List<?>`, and the service wants a `List<Shipment>`. Casting the list would assert a contract without checking a single element. Instead, pass a *class token*: a `Class<T>` object such as `Shipment.class` that names the runtime class to check and ties it to the method’s source-level return type.

```mermaid
flowchart LR
    I["Incoming batch"] --> E["Element check"]
    T["Class token"] --> E
    E --> W["Private working list"]
    E --> R["Rejected batch"]
    W --> P["Published snapshot"]
```

1. `Incoming batch` supplies the values to `Element check` without claiming they all have the same type.
2. `Class token` tells `Element check` which runtime types are acceptable.
3. For each valid value, `Element check` adds the checked reference to `Private working list`. The caller cannot see that list while validation is in progress.
4. On the first invalid value, `Element check` produces `Rejected batch` with the failing position. No partially checked list is returned.
5. Once every value has passed, `Private working list` becomes `Published snapshot`, an unmodifiable list whose structure does not depend on later changes to the input list.

```java
package com.example.shipping;

import java.util.ArrayList;
import java.util.List;
import java.util.Objects;

public final class CheckedBatch {
    public static <T> List<T> copyOf(List<?> values, Class<T> elementType) {
        Objects.requireNonNull(values, "values");
        Objects.requireNonNull(elementType, "elementType");
        if (elementType.isPrimitive()) {
            throw new IllegalArgumentException("Use a reference type");
        }

        List<T> checked = new ArrayList<>(values.size());
        int index = 0;
        for (Object candidate : values) {
            if (!elementType.isInstance(candidate)) {
                throw new IllegalArgumentException(
                        "Element " + index + " must be " + elementType.getName());
            }
            checked.add(elementType.cast(candidate)); // Checked cast, not an unchecked assertion.
            index++;
        }
        return List.copyOf(checked);
    }

    public static void main(String[] args) {
        List<?> legacy = List.of(new Shipment("S-1042"));
        List<Shipment> admitted = copyOf(legacy, Shipment.class);
        System.out.println(admitted.getFirst().trackingId());

        try {
            copyOf(List.of(new Shipment("S-1042"), "label pending"), Shipment.class);
        } catch (IllegalArgumentException failure) {
            System.out.println(failure.getMessage());
        }
    }
}
```

The first batch prints `S-1042`. The mixed batch prints `Element 1 must be com.example.shipping.Shipment`. `Class.isInstance` rejects null and incompatible values; the explicit test lets the error include the list position. `Class.cast` uses the same runtime type information and returns a value the compiler knows as `T`, with no unchecked cast in the adapter. The token can check a `Shipment` or a `List`, but there is no `List<Shipment>.class`. If the batch contains nested lists, check their elements too.

The check and copy take time and extra reference storage proportional to the batch size for an ordinary list. Limit batch size at the external boundary if large inputs can compete for heap space. Require the input list to remain stable during the copy: copying is not an atomic snapshot of a list that another thread is mutating. The result prevents structural changes to the returned list, but it does not freeze mutable elements.

Do this work where the type contract is missing, not at every hop. Once a batch has been checked and is under your control, keep `List<Shipment>` through the rest of the service. Let the compiler check ordinary calls, and make the boundary responsible for the runtime checks the compiler cannot make.

**Key points**

- Use a class token when a boundary must validate an argument type at runtime.
- Check each element before returning a typed collection; casting the container does not check its contents.
- Pay the validation and copy cost at the boundary, then preserve the checked type downstream.
