# Enums and Annotations

A shipment endpoint receives `"in-transit"`, stores it in a database, and uses it to decide whether a delivery update is allowed. At first, the endpoint, the database reader, and the delivery job all compare strings. A typo in one comparison compiles and fails only when a shipment takes that path.

The team replaces those internal strings with an enum: a Java type with a fixed set of named values. The endpoint still accepts `"in-transit"`, but it translates that string once, at the boundary. Code inside the application can now ask about `ShipmentStatus.IN_TRANSIT` without knowing how the status is spelled in JSON or in a database row.

Next, an operations dashboard needs to show which handlers own each shipment status. The team adds an annotation to each handler class. An annotation attaches structured information to a program element, such as a class or a method. The dashboard reads that information when the application starts.

The distinction matters during an incident. Adding a status should expose missing decisions at compile time where possible. Adding an annotation should change nothing unless a tool or application component actually reads it and acts on it.

**An enum defines a fixed set of typed values, while an annotation attaches typed metadata that has an effect only when a consumer interprets it.**

## Model a Closed Set

Use an enum when the values are part of the application’s rules and a developer should review the code when those values change. `QUEUED`, `IN_TRANSIT`, and `DELIVERED` fit that description. Carrier names do not if operators can add carriers without releasing the application. Those names belong in data, not in a Java type.

An enum constant is an instance of its enum type, not a string with a special spelling. The enum declares the instances, and ordinary application code cannot construct more. A constant can carry fields and expose methods. Here, each constant has a stable **external code**: a string agreed on by the application and anything that sends, stores, or reads the status outside the Java process.

```mermaid
flowchart LR
    Input["Incoming code"] --> Parser["fromCode"]
    Parser -->|Known| Status["ShipmentStatus"]
    Parser -->|Unknown| Failure["Input error"]
    Status --> Rules["ShipmentTransitions"]
    Status --> Encoder["code"]
    Encoder --> Storage["Stored code"]
```

1. **Incoming code** reaches **fromCode** as a string because an external system does not pass Java enum instances.
2. **fromCode** returns a **ShipmentStatus** for a known code. An unknown code takes the **Input error** branch so it cannot silently become a valid status.
3. **ShipmentTransitions** uses the typed **ShipmentStatus** to make a business decision without repeating any string comparisons.
4. **code** takes the same **ShipmentStatus** back across the boundary as a **Stored code**, preserving the agreed spelling.

Save each public type in the correspondingly named `.java` file under `com/example/shipping`. Start with the enum and its boundary conversion:

```java
package com.example.shipping;

import java.util.HashMap;
import java.util.Map;

public enum ShipmentStatus {
    QUEUED("queued"),
    IN_TRANSIT("in-transit"),
    DELIVERED("delivered");

    private static final Map<String, ShipmentStatus> BY_CODE = indexByCode();

    private final String code;

    ShipmentStatus(String code) {
        this.code = code;
    }

    public String code() {
        return code;
    }

    public static ShipmentStatus fromCode(String code) {
        ShipmentStatus status = code == null ? null : BY_CODE.get(code);
        if (status == null) {
            throw new IllegalArgumentException("Unknown shipment status: " + code);
        }
        return status;
    }

    private static Map<String, ShipmentStatus> indexByCode() {
        Map<String, ShipmentStatus> index = new HashMap<>();
        for (ShipmentStatus status : values()) {
            if (index.putIfAbsent(status.code(), status) != null) {
                throw new IllegalStateException("Duplicate shipment code: " + status.code());
            }
        }
        return Map.copyOf(index);
    }
}
```

Java supplies `values()` and `valueOf(String)` for every enum. `values()` returns the constants in declaration order. `ShipmentStatus.valueOf("IN_TRANSIT")` returns the named constant, but `ShipmentStatus.valueOf("in-transit")` throws `IllegalArgumentException`: it looks up the Java identifier, not the `code` field. Use `valueOf` when the input really is a Java constant name. Use `fromCode` when the input is part of an external contract.

To compare two values of the same enum type, use `==`. Two references to `ShipmentStatus.IN_TRANSIT` from the same loaded enum type refer to the same instance. The comparison does not depend on the code string. It does not dereference either operand, so comparing a status variable with a constant is safe even if the variable is `null`. That is not a reason to permit `null` in the domain: decide where absence is allowed and reject it elsewhere.

A **switch expression** selects and returns a value. An exhaustive switch covers every possible case for its selector type. For a non-null enum selector, you can cover all constants explicitly and leave out `default`. Here that omission is intentional:

```java
package com.example.shipping;

import java.util.Objects;

public final class ShipmentTransitions {
    private ShipmentTransitions() {
    }

    public static boolean allows(ShipmentStatus current, ShipmentStatus next) {
        Objects.requireNonNull(current, "current");
        Objects.requireNonNull(next, "next");
        return switch (current) {
            case QUEUED -> next == ShipmentStatus.IN_TRANSIT;
            case IN_TRANSIT -> next == ShipmentStatus.DELIVERED;
            case DELIVERED -> false;
        };
    }
}
```

If you add `RETURNED` to `ShipmentStatus` and recompile this class, the compiler requires you to decide which transitions start at `RETURNED`. It cannot infer broader business rules: the change still deserves a review of the destinations allowed by the other branches. A catch-all `default -> false` would remove even that first prompt and could leave returned shipments stuck with no diagnostic.

**Key points**
- Use an enum for a set of values that changes with code, not with routine data updates.
- Keep the Java constant name and the external code separate when they have different reasons to change.
- Omit `default` from an exhaustive switch when a new constant should force a decision at recompilation.

## Give Annotations a Reader

The operations dashboard needs to find the handler for `IN_TRANSIT`. It does not need every handler to contain a second switch, or a string that repeats the enum name. Instead, put the status next to the handler declaration and have one component build a lookup table.

An annotation declaration uses `@interface`. Its **elements** are named pieces of metadata with declared types. An element can hold a primitive, a `String`, a class literal, an enum constant, another annotation, or a one-dimensional array of one of those kinds. It cannot hold a general object or `null`. For an enum element, write the constant directly: `ShipmentStatus.IN_TRANSIT` is valid, but a method call such as `ShipmentStatus.fromCode("in-transit")` is not.

Two annotations on the declaration control where and when it is useful. `@Target` limits where the compiler lets you write it. `@Retention` controls how long it is kept: `SOURCE` ends at compilation, `CLASS` keeps it in the class file without making it available through ordinary runtime reflection, and `RUNTIME` makes it available through reflection. **Reflection** is the Java API for inspecting program elements at run time. If you omit `@Retention`, the policy is `CLASS`.

```java
package com.example.shipping;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

@Target(ElementType.TYPE)
@Retention(RetentionPolicy.RUNTIME) // The registry reads this after compilation.
public @interface HandlesStatus {
    ShipmentStatus value();
}
```

The element is named `value`, so `@HandlesStatus(ShipmentStatus.IN_TRANSIT)` is shorthand for `@HandlesStatus(value = ShipmentStatus.IN_TRANSIT)`. It has no default: a handler that declares the annotation must name a status. `ElementType.TYPE` allows type declarations; it cannot express “only concrete classes that implement `StatusHandler`.” That narrower rule belongs to the consumer.

```java
package com.example.shipping;

public interface StatusHandler {
    String displayLabel();
}
```

```java
package com.example.shipping;

@HandlesStatus(ShipmentStatus.IN_TRANSIT)
public final class InTransitHandler implements StatusHandler {
    @Override
    public String displayLabel() {
        return "On the way";
    }
}
```

The **registry** is a lookup component that associates each status with one supplied handler. It accepts handler instances through its constructor, so it does not need to discover classes, construct handlers reflectively, or know about a dependency injection framework.

```mermaid
flowchart LR
    Handlers["Supplied handlers"] --> Registry["HandlerRegistry constructor"]
    Registry --> Next{"More supplied handlers?"}
    Next -->|Yes| Annotation["Read HandlesStatus"]
    Annotation -->|Missing| StartupError["Configuration error"]
    Annotation -->|Present| Index["Index by status"]
    Index -->|Duplicate| StartupError
    Index -->|Unique| Next
    Next -->|No| Lookup["Frozen lookup"]
```

1. **Supplied handlers** go into the **HandlerRegistry constructor**. The caller decides which objects to include.
2. The constructor performs **Read HandlesStatus** on each handler’s concrete class. With a missing annotation it reports a **Configuration error**, rather than waiting for a dashboard request.
3. A present annotation goes to **Index by status**, which uses its enum value as the key. A duplicate also produces a **Configuration error**; neither handler silently wins.
4. Once all supplied handlers have unique keys, the constructor creates the **Frozen lookup**. A request can use the index without reading annotations again.

```java
package com.example.shipping;

import java.util.EnumMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

public final class HandlerRegistry {
    private final Map<ShipmentStatus, StatusHandler> handlersByStatus;

    public HandlerRegistry(List<? extends StatusHandler> handlers) {
        EnumMap<ShipmentStatus, StatusHandler> index =
                new EnumMap<>(ShipmentStatus.class);

        for (StatusHandler handler : handlers) {
            Class<?> handlerType = handler.getClass();
            HandlesStatus annotation =
                    handlerType.getDeclaredAnnotation(HandlesStatus.class);
            if (annotation == null) {
                throw new IllegalArgumentException(
                        "Missing @HandlesStatus on " + handlerType.getName());
            }
            ShipmentStatus status = annotation.value();
            if (index.putIfAbsent(status, handler) != null) {
                throw new IllegalArgumentException("Duplicate handler for " + status);
            }
        }
        handlersByStatus = Map.copyOf(index);
    }

    public StatusHandler requireHandler(ShipmentStatus status) {
        Objects.requireNonNull(status, "status");
        StatusHandler handler = handlersByStatus.get(status);
        if (handler == null) {
            throw new IllegalArgumentException("No handler for " + status);
        }
        return handler;
    }
}
```

`EnumMap` accepts keys from one enum type and uses an array internally, indexed by the constants’ positions. It is a useful choice for building this index because the set of possible keys is fixed. `Map.copyOf` creates an unmodifiable map for publication; the returned map need not itself be an `EnumMap`. It also does not make its handler objects immutable. This example’s handler is stateless, but a real handler that shares mutable state between request threads needs its own concurrency policy.

The registry permits partial coverage. That is appropriate if the dashboard enables a subset of handlers and asks only for those statuses. If the dashboard promises a handler for every status, validate coverage in the constructor by checking the keys against `ShipmentStatus.values()`. The point of startup validation is to enforce the promise the caller actually relies on, not to require every possible handler in every deployment.

**Key points**
- `@Target` limits placement, and `@Retention(RUNTIME)` allows runtime reflection to read the annotation.
- Use an enum-valued element when the metadata refers to a closed set of values.
- Validate missing and duplicate metadata when you build the registry, not on each request.
- An unmodifiable registry does not make the objects it contains thread-safe.

## Under the Hood

Follow two lines: the annotation on `InTransitHandler`, and the registry’s call to `getDeclaredAnnotation`. The first line produces class-file metadata. The second asks the runtime to interpret that metadata. Between those two moments, neither the compiler nor the JVM registers a shipment handler.

### From Source to Class File

The Java compiler checks `@Target`, checks that the required `value` element is present, and checks that its value is a `ShipmentStatus` constant. With `RUNTIME` retention, `javac` records the annotation on `InTransitHandler.class` in the `RuntimeVisibleAnnotations` class-file attribute. The stored enum element names both the enum type and the constant `IN_TRANSIT`. It does not store the constant’s position or the string `"in-transit"`.

`javac` also compiles `ShipmentStatus` as a class extending `java.lang.Enum<ShipmentStatus>`. Each constant has a `public static final` field of type `ShipmentStatus`. The compiler adds code that constructs the constants during **class initialization**, when the JVM executes the class’s static initialization code. The generated constructor call carries the constant name and its zero-based position, called its **ordinal**, as well as the explicit `code` argument. The name and ordinal belong to `Enum`; the code belongs to `ShipmentStatus`.

### At Startup and on the Request Path

Loading makes a class’s definition available to the JVM. Initialization is a separate step. When the enum is first actively used, the JVM initializes it before that use proceeds. The constants are constructed in declaration order, then the `BY_CODE` field initializer builds the map from those constants. That ordering is why `indexByCode()` can read initialized instances. Do not move registration into the enum constructor: the static map is not ready when the constants are being constructed.

For a given loaded class, one thread performs initialization while other threads that need the class initialized wait. In this application, startup calls `fromCode` before it constructs the registry, so the startup thread performs that work if it has not already happened. Without an early use, the first request that uses the enum can pay the initialization cost instead. If two constants accidentally share a code, `indexByCode()` throws during initialization. The first use can surface an `ExceptionInInitializerError`; later uses of that failed class can produce `NoClassDefFoundError`. The original duplicate-code exception is the one to find in the logs.

```mermaid
sequenceDiagram
    participant App as Application
    participant Enum as ShipmentStatus
    participant Reg as HandlerRegistry
    participant Cls as Class
    participant Meta as HandlesStatus
    App->>Enum: fromCode
    Enum-->>App: IN_TRANSIT
    App->>Reg: Construct with handlers
    Reg->>Cls: getDeclaredAnnotation
    Cls-->>Reg: Annotation instance
    Reg->>Meta: value
    Meta-->>Reg: IN_TRANSIT
    Reg-->>App: Registry ready
    App->>Reg: requireHandler
    Reg-->>App: InTransitHandler
```

1. **Application** calls **ShipmentStatus** through `fromCode`. On first use, the JVM initializes the enum, including its code index, before the method runs.
2. **ShipmentStatus** returns `IN_TRANSIT` to **Application**, translating the external code into the existing enum instance.
3. **Application** constructs **HandlerRegistry** with the handler objects it wants to expose. Startup remains in charge of which objects are registered.
4. **HandlerRegistry** calls `getDeclaredAnnotation` on **Class**, the runtime representation of the handler’s concrete type. This call looks at the class itself, not its interfaces or superclasses.
5. **Class** returns the annotation instance to **HandlerRegistry**. Java exposes it through the `HandlesStatus` annotation interface; it is not another handler object.
6. **HandlerRegistry** calls `value` on **HandlesStatus** to ask for the typed enum element.
7. **HandlesStatus** returns `IN_TRANSIT` to **HandlerRegistry**. Within the same loaded enum type, this is the same constant that `fromCode` returned, not a new enum object.
8. **HandlerRegistry** finishes the index and returns control to **Application**. All supplied handlers have been checked before the registry is ready.
9. **Application** calls `requireHandler` on **HandlerRegistry**. The demonstration does this on the startup thread; a server can make the same call later on a request thread.
10. **HandlerRegistry** returns **InTransitHandler** from the completed map. No metadata read, handler construction, or classpath scan is needed on that lookup path.

The important separation is between the contract of reflection and its representation. `Class.getDeclaredAnnotation` returns an object that implements the annotation interface, or `null` when the annotation is not directly present. Application code should call `value()` and rely on that contract, not on the concrete implementation class or the runtime’s internal caching. Duplicate-code validation is a property of `ShipmentStatus`; duplicate-handler validation is a property of `HandlerRegistry`. Neither check is supplied by the annotation machinery.

### See It Yourself

From the source root, after saving the lesson’s Java files, compile them and inspect the two class files with the JDK’s `javap` tool:

```bash
javac -d out com/example/shipping/*.java
javap -classpath out -v com.example.shipping.InTransitHandler
javap -classpath out -c -p com.example.shipping.ShipmentStatus
```

In the first disassembly, look for `RuntimeVisibleAnnotations`, then `HandlesStatus` and `IN_TRANSIT`. In the second, look for the static initializer: the constant construction and assignment appear before the call to `indexByCode`. To see the runtime path as well, put breakpoints in `indexByCode`, at the registry’s `getDeclaredAnnotation` call, and in `requireHandler`. Run the demonstration in the last section. The first two breakpoints show setup; the last shows the lookup after setup has finished.

**Key points**
- Enum constants are initialized instances; their class-file references in annotations use constant names, not ordinals.
- The JVM coordinates class initialization, and the first active use pays its cost.
- `getDeclaredAnnotation` reads directly declared runtime metadata; your code is responsible for acting on it.
- Build and validate a lookup once when request handling only needs its result.

## Keep Boundaries Stable in Production

The shortest storage implementation is often the most expensive one to change. `ordinal()` tells you a constant’s current position in its declaration. If `IN_TRANSIT` was at index `1` and you insert `PICKED_UP` there, old rows still contain `1`, but the application can now read them as `PICKED_UP`. No exception is required. The application could display the wrong status and make subsequent decisions from it.

```mermaid
flowchart LR
    Before["IN_TRANSIT before edit"] --> Ordinal["Store ordinal 1"]
    Ordinal --> Reordered["Read after insertion"]
    Reordered --> Wrong["PICKED_UP"]
    Before --> Code["Store in-transit"]
    Code --> SameReader["Read after insertion"]
    SameReader --> Correct["IN_TRANSIT"]
```

1. **IN_TRANSIT before edit** can take either storage path. At this point its ordinal is `1` and its external code is `in-transit`.
2. **Store ordinal 1** records the declaration position. **Read after insertion** interprets `1` using the new declaration, where it selects **PICKED_UP**.
3. **Store in-transit** records the external meaning instead. The second **Read after insertion** uses `fromCode`, which still selects **IN_TRANSIT** because its external code did not change.

Here are both storage approaches. These methods represent what would be written to and read from a column; they do not include database access.

```java
package com.example.shipping;

public final class StatusStorage {
    private StatusStorage() {
    }

    public static int writeFragile(ShipmentStatus status) {
        return status.ordinal(); // Wrong: declaration order becomes stored data.
    }

    public static ShipmentStatus readFragile(int storedValue) {
        return ShipmentStatus.values()[storedValue];
    }

    public static String writeStable(ShipmentStatus status) {
        return status.code(); // Right: store the agreed external code.
    }

    public static ShipmentStatus readStable(String storedValue) {
        return ShipmentStatus.fromCode(storedValue);
    }
}
```

Persisting `name()` avoids the reordering problem, but a source rename then becomes a data migration. A separate code lets you rename a Java constant without rewriting rows or changing payloads. It does not make every rename safe: an already compiled class bearing `@HandlesStatus(ShipmentStatus.IN_TRANSIT)` still names `IN_TRANSIT` in its metadata. If you remove that name without rebuilding the annotated class, reading the annotation element can throw `EnumConstantNotPresentException`.

Plan for mixed versions during a rollout. If a new release writes `"returned"` while old workers still use the original enum, an old worker will reject the code. For a queue consumer, repeated delivery of that same event can waste processing capacity without making it any more readable. Deploy readers that recognize the code before enabling writers to emit it. Where you cannot control the producer, decide explicitly whether to reject, retain for review, or preserve an unknown value outside the enum. Do not translate it into a known status just to keep the pipeline moving.

There is a similar split with switches. An exhaustive switch gives you a check when you **recompile its source**. An older compiled switch expression can still encounter a newer constant at run time if the enum and its consumer are deployed separately. If no label matches that constant, the expression can throw `MatchException`. Recompile and deploy tightly coupled enum consumers together, or handle version differences before the value reaches the switch.

Keep the startup work bounded as well. The registry inspects only the handlers passed to it. A classpath scan on every dashboard request would make each request repeat discovery work and allocate results that do not change. Under concurrent load, that repeated work competes with the actual request processing. Prefer explicit registration for a small, known set. If your application needs discovery, make it a startup operation and validate the result before accepting traffic.

**Key points**
- Do not store or transmit an enum’s ordinal; reordering can silently change its meaning.
- Roll out support for new external codes on readers before writers start emitting them.
- Exhaustiveness checks protect recompiled source, not every combination of old and new binaries.
- Bound startup discovery and keep it off the request path.

## What Enums and Annotations Are NOT

```mermaid
flowchart LR
    Status["ShipmentStatus"] -->|Defines| Values["Allowed Java values"]
    Values -->|Do not define| Protocol["External protocol"]
    Annotation["HandlesStatus"] -->|Declares| Metadata["Handler metadata"]
    Registry["HandlerRegistry"] -->|Reads| Metadata
    Lookup["Exact-class lookup"] -->|Does not inspect| Parent["Parent class"]
```

1. **ShipmentStatus** defines the **Allowed Java values**. It gives Java code a type to check and compare.
2. Those **Allowed Java values** do not define the **External protocol**. The protocol needs its own spelling and rules for changes and unknown values.
3. **HandlesStatus** declares **Handler metadata**. That mark does not execute a registration operation.
4. **HandlerRegistry** reads the **Handler metadata** and builds the status-to-handler map. The registry is where the behavior lives.
5. **Exact-class lookup** does not inspect the **Parent class**. If an application introduces wrappers or subclasses, it must choose which declaration to inspect.

### Not an External Protocol

An enum is useful inside code you can rebuild. A message schema or database column also has to serve readers you may not be able to update immediately. The `writeStable` and `readStable` methods use a deliberate translation between those two environments. They do not make Java declaration order, `toString()`, or every new enum constant part of the external agreement.

The same design test applies to inputs you do not own. If a carrier can add a status at any time, model the carrier’s raw code at the integration boundary and map only recognized cases into your own domain. A closed internal set can coexist with an open external one.

### Not Executable Behavior

Annotating a handler does not add it to a collection, invoke a method, or stop two classes from claiming the same status. The compiler checks that the annotation’s value has the right type. It does not enforce one handler per status. To see the difference, leave `@HandlesStatus` on `InTransitHandler` but omit its instance from the registry’s constructor argument. Construction succeeds with an empty list; `requireHandler(IN_TRANSIT)` fails because nothing was supplied.

If you only need a label and it is part of the enum’s own data, put it on the enum. A separate handler registry earns its cost when different components own the behavior, or when the set of installed handlers varies. Otherwise it adds startup validation and an extra lookup without solving a real problem.

### Not Automatically Inherited

`getDeclaredAnnotation` asks only about the exact class. `Class.getAnnotation` can find a superclass annotation if the annotation type is itself marked `@Inherited`; that rule does not copy annotations from implemented interfaces or from overridden methods. `HandlesStatus` is intentionally not marked `@Inherited`: a subclass should not accidentally claim ownership of a status just because its parent does.

An object passed through a framework can also be a **proxy**, an object that intercepts calls before forwarding them to a target. Its runtime class may not be the class that carries the annotation. Replacing `getDeclaredAnnotation` with `getAnnotation` is not a general fix. The registry shown here expects concrete handler instances. If you later accept proxies, define how the caller supplies the annotated class or resolve the target type using the framework that created the proxy.

**Key points**
- A Java enum does not, by itself, specify a durable external contract.
- An annotation describes a declaration; a reader implements the resulting behavior.
- Choose exact-class or inherited lookup deliberately, especially when objects are wrapped.

## Putting It All Together

The endpoint should translate the input, check the domain rule, and ask for a handler only when it needs one. Here is a runnable version of that path. It uses one handler because it demonstrates one transition: `QUEUED` to `IN_TRANSIT`.

```mermaid
flowchart LR
    Input["in-transit"] --> Parse["fromCode"]
    Parse --> Setup["Construct HandlerRegistry"]
    Setup --> Check["ShipmentTransitions.allows"]
    Check -->|Allowed| Lookup["requireHandler, then displayLabel"]
    Check -->|Denied| Reject["Transition error"]
    Lookup --> Label["Print On the way"]
    Label --> Code["Call code() on parsed status and print in-transit"]
```

1. **in-transit** is the incoming string. **fromCode** translates it into `ShipmentStatus.IN_TRANSIT`.
2. The application constructs **HandlerRegistry** with one `InTransitHandler`, then calls **ShipmentTransitions.allows** with `QUEUED` and the parsed status. An allowed transition reaches **requireHandler**; a denied one stops with a **Transition error**.
3. **requireHandler** returns the registered handler for `IN_TRANSIT`. The application calls `displayLabel()` on that handler and prints **On the way**.
4. The typed value from **fromCode** also supplies the storage code: **Call code() on parsed status and print in-transit**. The program prints it only after the transition is accepted.

```java
package com.example.shipping;

import java.util.List;

public final class ShippingDemo {
    private ShippingDemo() {
    }

    public static void main(String[] args) {
        ShipmentStatus requested = ShipmentStatus.fromCode("in-transit");
        HandlerRegistry registry = new HandlerRegistry(List.of(new InTransitHandler()));

        if (!ShipmentTransitions.allows(ShipmentStatus.QUEUED, requested)) {
            throw new IllegalStateException("Shipment transition not allowed");
        }

        System.out.println(registry.requireHandler(requested).displayLabel());
        System.out.println(requested.code()); // This is what crosses the storage boundary.
    }
}
```

After compiling with the `javac` command from the inspection section, run the program:

```bash
java -cp out com.example.shipping.ShippingDemo
```

```text
On the way
in-transit
```

To check the failure boundaries, try two changes separately. Replace the input with `"in_transit"` and the program stops at `fromCode`, before it makes a transition decision. Restore `"in-transit"` and pass two `InTransitHandler` instances to the constructor: now parsing succeeds, but the registry rejects the duplicate before the first lookup. The two failures point to different owners. The first is an input contract problem. The second is a configuration problem.

That separation is the design: the enum owns the domain vocabulary, the boundary methods own the external spelling, and the registry owns the meaning of the annotation. When one of those responsibilities changes, you know where to look and which contracts must stay intact.

**Key points**
- Translate external strings once, and make internal decisions with typed values.
- Validate handler metadata during setup and use the completed lookup during requests.
- Treat enum changes as code changes and external code changes as compatibility changes.
