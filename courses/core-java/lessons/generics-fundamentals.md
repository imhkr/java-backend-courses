# Generics Fundamentals

The order service receives an order ID from an HTTP request and uses it to look up an order. Its shared lookup code also handles customer IDs. At first, the lookup accepts and returns `Object`, so Java lets a caller pass a customer ID to an order lookup. It also makes the caller cast the result, which means asking Java to treat an `Object` reference as a more specific type.

That design passes tests that use the right IDs. Then a handler forwards the wrong ID. The lookup returns nothing, and the service reports a missing order. In another handler, a mistaken result cast throws `ClassCastException`. Neither failure points directly to the bad method call.

Giving orders and customers distinct ID types helps, but you still need a lookup that preserves the connection between an ID and its result. You could write a separate lookup class for each pair, or you could tell Java which parts of the lookup vary and let it check those parts at every call.

With the second design, the order lookup accepts `OrderId` and returns `Optional<Order>`, a result that contains either one order or no order. Passing a `CustomerId` to it is now a compilation error. Looking up a well-typed but absent order is still a normal result.

**Generics let you declare code with type parameters so the compiler can check how input, output, and stored value types relate without requiring a separate implementation for each combination.**

## What the Lookup Needs to Promise

A *type parameter* is a name for a type that a declaration does not fix yet. In `IndexedLookup<K, V>`, `K` names the key type and `V` names the value type. A *type argument* supplies a type for one of those parameters. In `IndexedLookup<OrderId, Order>`, the arguments are `OrderId` and `Order`. The resulting use of the generic class is a *parameterized type*.

The important part is not that the lookup can handle many types. A lookup based on `Object` already does that. The important part is that a particular lookup fixes the same `K` and `V` across its operations. A `put` that takes `K` and `V` and a `get` that takes `K` and returns `V` are now parts of one contract.

```mermaid
flowchart LR
    A["Lookup declaration"] --> B["Order lookup"]
    A --> C["Customer lookup"]
    B --> D["OrderId in, Order out"]
    C --> E["CustomerId in, Customer out"]
```

1. **Lookup declaration** defines one implementation and names its two variable types, `K` and `V`.
2. **Order lookup** supplies `OrderId` for `K` and `Order` for `V`. Its contract is **OrderId in, Order out**: callers use an `OrderId` to retrieve an `Order`.
3. **Customer lookup** supplies `CustomerId` for `K` and `Customer` for `V`. Its contract is **CustomerId in, Customer out**, even though the same implementation handles the lookup.

Java checks those contracts using the types it knows at compilation. First, define the domain types. A record is a compact way to declare a value and its components; here the two ID records have the same component type but are still distinct Java types.

```java
package com.example.generics;

import java.util.Objects;

public final class LookupTypes {
    private LookupTypes() {
    }

    public record OrderId(String value) {
        public OrderId {
            Objects.requireNonNull(value, "value");
        }
    }

    public record CustomerId(String value) {
        public CustomerId {
            Objects.requireNonNull(value, "value");
        }
    }

    public record Order(OrderId id) {
        public Order {
            Objects.requireNonNull(id, "id");
        }
    }

    public record Customer(CustomerId id) {
        public Customer {
            Objects.requireNonNull(id, "id");
        }
    }
}
```

Notice what these records do and do not establish. Java can distinguish `new OrderId("417")` from `new CustomerId("417")`. It cannot tell whether `"417"` came from the right request field or whether the caller may view that order. Parse and validate incoming data at the application boundary; use types to preserve distinctions once you have made them.

Here is the old approach with a minimal in-memory implementation. A `Map` stores associations from keys to values. `Map<Object, Object>` is a valid parameterized type, but its public contract intentionally allows any object as either a key or a value.

```java
package com.example.generics;

import java.util.HashMap;
import java.util.Map;

import com.example.generics.LookupTypes.CustomerId;
import com.example.generics.LookupTypes.Order;
import com.example.generics.LookupTypes.OrderId;

public final class ObjectLookup {
    private final Map<Object, Object> entries = new HashMap<>();

    public void put(Object key, Object value) {
        entries.put(key, value);
    }

    public Object get(Object key) {
        return entries.get(key);
    }

    public static void main(String[] args) {
        OrderId orderId = new OrderId("417");
        CustomerId customerId = new CustomerId("417");
        ObjectLookup lookup = new ObjectLookup();
        lookup.put(orderId, new Order(orderId));

        System.out.println(lookup.get(customerId)); // Wrong ID compiles and prints null.
        lookup.put(orderId, customerId);
        Order order = (Order) lookup.get(orderId); // Throws ClassCastException here.
        System.out.println(order);
    }
}
```

The second write is the mistake, but the exception occurs at the read. With a shared component, those operations can happen in different handlers. Fixing only the cast would leave the write contract just as permissive.

**Key points**
- A type parameter names a variable type; a type argument supplies a type for it.
- Reusing a type parameter across operations expresses a relationship the compiler can check.
- Distinct domain types prevent category mistakes, not invalid input or unauthorized access.

## Build a Type-Safe Lookup

Put the type parameters on the class when the relationship must hold across calls on the same object. The field, the insertion method, and both read methods below all use the class's `K` and `V`. `HashMap<K, V>` is the concrete map implementation; the field is declared as `Map<K, V>` because this class needs only the map contract.

```mermaid
flowchart LR
    A["Order handler"] -->|"put OrderId and Order"| B["IndexedLookup"]
    A -->|"find by OrderId"| B
    B -->|"read or write"| C["Map"]
    C -->|"Order or null on read"| B
    B -->|"Optional of Order"| A
```

1. **Order handler** supplies an `OrderId` and an `Order` to **IndexedLookup**. The compiler checks both arguments before the application can run.
2. **Order handler** calls **IndexedLookup** again with an `OrderId` to find the order. The key type stays the same across writes and reads.
3. **IndexedLookup** delegates each write or read to **Map**, which stores the association or searches for the key.
4. On a read, **Map** returns an `Order` if it finds the key, or `null` if it does not. Null values are disallowed on writes, so the two outcomes are unambiguous.
5. **IndexedLookup** returns an **Optional of Order** to **Order handler**. A missing entry becomes an empty result, not a caller-written cast.

```java
package com.example.generics;

import java.util.HashMap;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;

public final class IndexedLookup<K, V> {
    private final Map<K, V> entries = new HashMap<>();

    public void put(K key, V value) {
        entries.put(Objects.requireNonNull(key, "key"),
                Objects.requireNonNull(value, "value"));
    }

    public Optional<V> find(K key) {
        return Optional.ofNullable(get(key));
    }

    public V get(K key) {
        return entries.get(Objects.requireNonNull(key, "key"));
    }
}
```

The example keeps `get` so you can inspect a direct generic return later. Its convention is that a miss returns `null`. In an application API, prefer a single public read method unless callers really need both conventions. `find` makes absence explicit in its return type.

One subtlety is that `Map.get` accepts `Object`, not `K`. If the handler held a `Map<OrderId, Order>` directly, `map.get(customerId)` would compile. Here the handler calls `IndexedLookup.find(K)` instead. The wrapper is useful because its public method enforces a stricter key rule than the map it uses.

A generic method declares its own type parameters before the return type. Each invocation can supply or infer its own type arguments. `requireFound` below uses `<T>` to say that the contained value and the returned value have the same type. It does not need to know whether that value is an order or a customer. Such a helper would be useful if multiple callers shared the same missing-value policy; for a single caller, invoking `orElseThrow` directly is simpler.

```java
package com.example.generics;

import java.util.NoSuchElementException;
import java.util.Optional;

import com.example.generics.LookupTypes.Customer;
import com.example.generics.LookupTypes.CustomerId;
import com.example.generics.LookupTypes.Order;
import com.example.generics.LookupTypes.OrderId;

public final class LookupDemo {
    private LookupDemo() {
    }

    public static <T> T requireFound(Optional<T> result, String message) {
        return result.orElseThrow(() -> new NoSuchElementException(message));
    }

    public static void main(String[] args) {
        IndexedLookup<OrderId, Order> orders = new IndexedLookup<>();
        IndexedLookup<CustomerId, Customer> customers = new IndexedLookup<>();
        OrderId orderId = new OrderId("417");
        CustomerId customerId = new CustomerId("417");

        orders.put(orderId, new Order(orderId));
        customers.put(customerId, new Customer(customerId));
        // orders.find(customerId); // Does not compile: CustomerId is not OrderId.
        // orders.put(orderId, new Customer(customerId)); // Wrong value type.

        Order order = requireFound(orders.find(orderId), "Order 417 not found");
        Customer customer = requireFound(customers.find(customerId), "Customer 417 not found");
        System.out.println(order.id().value());
        System.out.println(customer.id().value());
        System.out.println(orders.find(new OrderId("999")).isEmpty());
    }
}
```

*Type inference* means the compiler determines type arguments from the information at a call or construction site. The empty angle brackets in `new IndexedLookup<>()` are called the *diamond*. The assignment tells the compiler the types to use. In `requireFound(orders.find(orderId), ...)`, the argument is an `Optional<Order>`, so the compiler infers `T` as `Order`. Neither mechanism guesses from values at runtime.

Sometimes generic code needs a promise stronger than “this is some reference type.” An *upper bound* restricts the acceptable type arguments and gives the implementation operations it is allowed to call. In the next example, `K extends Comparable<K>` says a `K` can be compared with another `K`. In a type parameter declaration, `extends` introduces the bound even when the bound is an interface.

```java
package com.example.generics;

public final class KeyOrder {
    private KeyOrder() {
    }

    public static <K extends Comparable<K>> K earlier(K left, K right) {
        return left.compareTo(right) <= 0 ? left : right;
    }

    public static void main(String[] args) {
        String earlierCode = earlier("ORD-0417", "ORD-0420");
        System.out.println(earlierCode); // ORD-0417
        // earlier(new Object(), new Object()); // Object does not meet the bound.
    }
}
```

Without the bound, Java has no reason to allow `left.compareTo(right)`. Do not add it to `IndexedLookup`: a hash-based lookup needs equality and hashing, not ordering. Add a bound where the implementation needs a capability, not because some callers happen to supply it.

**Key points**
- Class type parameters link operations across calls; method type parameters link types within a call.
- Diamond and method inference reduce repetition without weakening type checks.
- Use a bound to grant an operation the implementation needs, such as `compareTo`.
- A generic wrapper can enforce a stronger contract than the library type it wraps.

## Under the Hood

Consider `Order order = orders.get(orderId);`. Java checks it in two different forms. The compiler sees the parameterized type and verifies the source contract. The Java Virtual Machine (JVM) executes the compiled form and checks that the returned object is an `Order` where the caller needs one.

A *method descriptor* is the class-file form of a method's parameter and return types used for JVM linkage. *Type erasure* removes type arguments from parameterized types and replaces a type variable with the erasure of its leftmost bound. `K` and `V` in this lookup have no explicit bounds, so both erase to `Object`. That leaves `IndexedLookup.get` with one executable descriptor: `(Ljava/lang/Object;)Ljava/lang/Object;`. The class file also keeps generic declaration information in a `Signature` attribute. A compiler can use that information when checking code against the compiled class, but it does not give each instance a separate set of runtime type arguments.

```java
package com.example.generics;

import com.example.generics.LookupTypes.Order;
import com.example.generics.LookupTypes.OrderId;

public final class LookupTrace {
    private LookupTrace() {
    }

    public static Order read(IndexedLookup<OrderId, Order> orders, OrderId orderId) {
        return orders.get(orderId); // Compiles to a call followed by checkcast.
    }

    public static void main(String[] args) {
        IndexedLookup<OrderId, Order> orders = new IndexedLookup<>();
        OrderId orderId = new OrderId("417");
        orders.put(orderId, new Order(orderId));
        System.out.println(read(orders, orderId).id().value());
    }
}
```

```mermaid
sequenceDiagram
    participant C as javac
    participant J as Caller on JVM
    participant L as IndexedLookup
    participant H as HashMap
    C->>C: Check key and result types
    C->>C: Emit erased call and checkcast
    J->>L: get with OrderId reference
    L->>H: get with non-null key
    H-->>L: Order reference
    L-->>J: Return as Object
    J->>J: checkcast to Order
```

1. **javac** checks the key and result types at compilation. The receiver type is `IndexedLookup<OrderId, Order>`, so the argument must be assignable to `OrderId` and the expression has type `Order`. Passing `null` would compile but fail the lookup's runtime null check.
2. **javac** emits a call to the erased method descriptor and a `checkcast` instruction for `Order`. The call works with the method that actually exists in the class file; the cast preserves the caller's checked source type.
3. **Caller on JVM** passes an `OrderId` reference to **IndexedLookup**. A reference identifies a Java object; passing it as an `Object` does not convert the object into a different one.
4. **IndexedLookup** checks that the key is not null and calls **HashMap** through the `Map.get` interface method. The map hashes the key to locate candidate entries and uses key equality as needed to identify the match.
5. **HashMap** returns the stored `Order` reference to **IndexedLookup**. It returns `null` on a miss, but this trace inserted the order first.
6. **IndexedLookup** returns the reference to **Caller on JVM** under its erased `Object` return type. There is no new result object at this step.
7. **Caller on JVM** executes `checkcast` to `Order`. The reference points to an `Order`, so execution continues. A `null` reference also passes `checkcast`; the cast validates type, not presence.

Compilation builds the class files, not the lookup instances. When the JVM loads `IndexedLookup` in this application, it does not create separate classes for the order lookup and the customer lookup. When the application executes `new IndexedLookup<>()`, the constructor initializes a fresh `HashMap` for that instance. Insertion stores key and value references in that map. Separate maps hold separate entries, even though they run the same methods.

The read uses the calling thread from `LookupTrace.main` all the way through `HashMap.get`. No thread, queue, or scheduler is introduced by the type parameters. If two request threads share one lookup, erasure is not what makes that dangerous: the shared mutable `HashMap` is. Likewise, generic lookup code does not scan values to verify that a map contains only orders. The source checks work because typed writes obey the same contract as typed reads.

That distinction explains a production failure you can diagnose: when untyped code stores the wrong reference, the erased lookup may return it normally. The `ClassCastException` occurs at a later typed read, where `checkcast` runs. When you see such an exception on a line with no explicit cast, inspect which call on that line returns a type parameter and then trace the paths that wrote the value.

### See It Yourself

Save each public top-level class in its own matching `.java` file under `src/main/java/com/example/generics/`. Keep `OrderId`, `CustomerId`, `Order`, and `Customer` nested in `LookupTypes.java`. Run these commands with a Java 25 JDK. `-Xlint:rawtypes,unchecked` enables warnings about missing type arguments and operations the compiler cannot fully verify. `javap` disassembles class files; `-c` shows instructions and `-s` shows descriptors.

```bash
javac --release 25 -Xlint:rawtypes,unchecked -d out \
  src/main/java/com/example/generics/*.java
java -cp out com.example.generics.LookupTrace
javap -classpath out -c -s com.example.generics.LookupTrace
javap -classpath out -c -s com.example.generics.IndexedLookup
```

`LookupTrace` prints `417`. In `LookupTrace.read`, look for `invokevirtual` calling `IndexedLookup.get`, then `checkcast` naming `LookupTypes$Order`, the compiled name of the nested record. In `IndexedLookup.get`, look for `invokeinterface` calling `Map.get` and the `Object` return descriptor. To see the generic declaration alongside that descriptor, run `javap -classpath out -v com.example.generics.IndexedLookup` and look for `Signature`.

**Key points**
- The compiler checks a parameterized contract and emits executable calls using erased descriptors.
- A typed read may contain a compiler-inserted `checkcast` even when the source contains no cast.
- Parameterizations share a class implementation; each constructed lookup has its own map.
- Generic declaration metadata is not a per-instance runtime check on stored values.

## Keep the Contract in Production

A *raw type* is the name of a generic type used without its type arguments, such as `IndexedLookup` instead of `IndexedLookup<OrderId, Order>`. Java permits raw types so older code can still call generic APIs. A raw reference to an existing lookup points to the same instance, but the compiler can no longer enforce its key and value arguments through that reference.

*Heap pollution* occurs when a variable of a parameterized type refers to an object that does not conform to that parameterization. An unchecked raw-type write can create this state even if nobody reads the bad entry. Here `orders` is supposed to return only `Order` values. A legacy writer using the raw reference can break that assumption without triggering a failure at the write.

```mermaid
flowchart LR
    A["Legacy payload"] --> B["Raw writer"]
    A --> C["Checked writer"]
    B --> D["Invalid entry stored"]
    D --> E["Typed read throws"]
    C --> F{"Value matches key?"}
    F -->|"No"| G["Reject at write"]
    F -->|"Yes"| H["Store Order"]
```

1. **Legacy payload** carries a value whose declared type is `Object`. It can reach either writer, so the writer must decide what to trust.
2. **Raw writer** bypasses the lookup's type contract. The result is **Invalid entry stored** when it writes a customer under an order key.
3. **Typed read throws** when a later caller asks for an `Order` and the JVM cast encounters the stored customer instead.
4. **Checked writer** asks **Value matches key?** It verifies both that the value is an `Order` and that the order carries the expected `OrderId`.
5. On **No**, **Reject at write** stops the bad value at the boundary where it entered.
6. On **Yes**, **Store Order** passes a checked `Order` into the parameterized lookup without weakening its API.

```java
package com.example.generics;

import com.example.generics.LookupTypes.Customer;
import com.example.generics.LookupTypes.CustomerId;
import com.example.generics.LookupTypes.Order;
import com.example.generics.LookupTypes.OrderId;

public final class RawLookupDemo {
    private RawLookupDemo() {
    }

    public static void main(String[] args) {
        IndexedLookup<OrderId, Order> orders = new IndexedLookup<>();
        OrderId orderId = new OrderId("417");
        IndexedLookup legacy = orders; // Raw type: the type arguments are missing.
        legacy.put(orderId, new Customer(new CustomerId("417"))); // Unchecked call.
        Order order = orders.get(orderId); // ClassCastException at the typed read.
        System.out.println(order);
    }
}
```

Keep warnings visible while migrating legacy code. A raw-type warning points to a declaration missing its arguments. An unchecked-call warning points to an operation that no longer gets the generic checks you expect. Suppressing either warning does not add a runtime validation step. In code you control, fix the signature; at a boundary you cannot change, convert the untyped payload into a checked value before writing it.

```java
package com.example.generics;

import java.util.Objects;

import com.example.generics.LookupTypes.Order;
import com.example.generics.LookupTypes.OrderId;

public final class CheckedOrderWriter {
    private final IndexedLookup<OrderId, Order> orders;

    public CheckedOrderWriter(IndexedLookup<OrderId, Order> orders) {
        this.orders = Objects.requireNonNull(orders, "orders");
    }

    public void accept(OrderId expectedId, Object payload) {
        Objects.requireNonNull(expectedId, "expectedId");
        if (!(payload instanceof Order order)) {
            throw new IllegalArgumentException("Expected an Order"); // Reject untyped data here.
        }
        if (!expectedId.equals(order.id())) {
            throw new IllegalArgumentException("Order ID does not match the key");
        }
        orders.put(expectedId, order);
    }
}
```

The ID check is not redundant. `orders.put(new OrderId("417"), new Order(new OrderId("999")))` is well typed. Both IDs belong to the right category, but the association is wrong. If every writer must maintain that invariant, prefer an order-specific method that accepts just `Order` and derives the key. Keep the generic lookup as an implementation detail rather than repeating the check at every producer.

Also decide who owns the map. The example is appropriate for a local, bounded dataset owned by one thread. If multiple request threads perform reads and writes, `HashMap` does not coordinate them. Replacing it with a `ConcurrentHashMap` can make individual map operations safe for that use, but it will not turn separate operations such as “find, then insert if missing” into one atomic action. That needs a design that makes the whole operation indivisible from another thread's point of view.

Under sustained load, entry count matters as much as access safety. The example never removes entries. Turning it into a service-wide store for every order response retains those objects as long as the map keeps referencing them. If you need a cache, decide what limits its size, when entries expire, and which store remains authoritative. These are runtime policies. Neither a generic declaration nor a concurrent map supplies them.

**Key points**
- Treat raw-type and unchecked warnings as evidence of a weakened contract.
- Validate untyped data where it enters, and check domain invariants separately from types.
- Choose ownership, concurrency, and retention policies independently of the generic API.

## What Generics Are NOT

Three refusals that look similar at first are actually protecting different contracts.

```mermaid
flowchart LR
    A["Generic API"] --> B["No widening by type argument"]
    A --> C["No instance argument test"]
    A --> D["No primitive type argument"]
```

1. **Generic API** describes a relationship in the type system, not permission to ignore how objects are used or represented.
2. **No widening by type argument** means an `Integer` can be used as a `Number`, but a mutable `List<Integer>` cannot be treated as a `List<Number>`.
3. **No instance argument test** means an object can be recognized as an `IndexedLookup`, but the JVM cannot use its class alone to establish that it is an order lookup.
4. **No primitive type argument** means that a concrete type argument must be a reference type. An integer list uses `Integer` rather than `int`; a parameterized type can also use a wildcard such as `?`.

### Not element-by-element subtyping

*Invariance* means that a subtype relationship between type arguments does not automatically become a subtype relationship between parameterized types. `Integer` is a subtype of `Number`: a method accepting `Number` can take an `Integer`. But `List<Integer>` is not a subtype of `List<Number>`. If it were, a writer using the second reference could insert a `Double` into the first list.

Use a list whose declared element type matches what you actually intend to store. When you need a broader list, create one and copy the values into it rather than treating an integer list as that broader list.

```java
package com.example.generics;

import java.util.ArrayList;
import java.util.List;

public final class NumberLists {
    private NumberLists() {
    }

    public static void main(String[] args) {
        List<Integer> counts = new ArrayList<>(List.of(417));
        // List<Number> aliases = counts; // Rejected: aliases could add a Double.
        List<Number> readings = new ArrayList<Number>(counts); // New list, not an alias.
        readings.add(2.5);
        System.out.println(counts.size()); // 1
        System.out.println(readings.size()); // 2
    }
}
```

The copy allocates a new list and copies element references, not the elements themselves. Its constructor is explicitly designed to accept values from lists of compatible element types. When copying would be wasteful and the caller only needs to read, Java has a way to express that narrower access contract; that's the motivation for wildcards in the next lesson.

### Not a runtime test for the type arguments

For an arbitrary `Object`, `instanceof` can establish that it is a `List`, but not that it is a `List<Order>`. In `List<?>`, the `?` is a *wildcard*: it says the element type is unknown. That is enough to test for a list and read elements as `Object`. To accept an untyped list as orders, test each element and build a typed result.

```java
package com.example.generics;

import java.util.ArrayList;
import java.util.List;

import com.example.generics.LookupTypes.Order;

public final class OrderPayloads {
    private OrderPayloads() {
    }

    public static List<Order> readOrders(Object payload) {
        // if (payload instanceof List<Order> orders) { } // Cannot test this from Object.
        if (!(payload instanceof List<?> candidates)) {
            throw new IllegalArgumentException("Expected a list");
        }

        List<Order> orders = new ArrayList<>(candidates.size());
        for (Object candidate : candidates) {
            if (!(candidate instanceof Order order)) {
                throw new IllegalArgumentException("Expected an Order element");
            }
            orders.add(order); // Only checked values enter the result.
        }
        return List.copyOf(orders);
    }
}
```

The validation walks the list and allocates a separate result. Pay that cost at an untyped boundary when you need a typed collection you can trust. Do not repeat it at every method on a path that already accepts `List<Order>` and has no unchecked writes.

### Not primitive specialization

A *primitive* is a Java value type such as `int`; `Integer` is its reference-type wrapper. *Boxing* converts an `int` to an `Integer`, and *unboxing* extracts the `int` again. Generic collections use references, so storing counts in `List<Integer>` can incur boxing and reference storage. Unboxing a null `Integer` throws `NullPointerException`.

```java
package com.example.generics;

import java.util.List;

public final class CountStorage {
    private CountStorage() {
    }

    public static void main(String[] args) {
        // List<int> invalid; // Primitive type arguments are not allowed.
        List<Integer> counts = List.of(417, 420);
        int firstCount = counts.getFirst(); // Unboxes Integer to int.
        int[] denseCounts = {417, 420}; // Stores primitive values directly.
        System.out.println(firstCount == denseCounts[0]); // true
    }
}
```

Use the collection if you need its API and the cost is acceptable. An array is a reasonable fit for a fixed-size batch of primitive numbers that you process by position. Measure before changing a straightforward collection API to save a cost that may not matter on the path you care about.

**Key points**
- Subtyping of element types does not make mutable parameterized lists interchangeable.
- From an untyped reference, check the container and validate its contents separately.
- Generic collections use reference types; use a primitive representation when it fits the workload.

## Putting It All Together

Expose the type you want the caller to work with. An order-facing class should speak in `OrderId`, `Order`, and an explicit missing result. It can keep the generic lookup private and derive every key from the order itself. That removes the opportunity to pass a valid but mismatched ID on insertion.

```mermaid
flowchart LR
    A["Order"] --> B["Order directory"]
    B -->|"derive ID and store"| C["Typed lookup"]
    D["OrderId"] --> E["Find order"]
    E --> C
    C --> F{"Entry found?"}
    F -->|"Yes"| G["Present order"]
    F -->|"No"| H["Empty result"]
```

1. **Order** arrives at **Order directory**, which accepts the domain value rather than an independently supplied key.
2. **Order directory** derives the ID from that order and writes both to **Typed lookup**, preserving both the generic types and the association.
3. **OrderId** reaches **Find order** on a read. It is the only ID type the method accepts, and the method delegates to **Typed lookup**.
4. **Typed lookup** asks **Entry found?** by looking up the ID in its map.
5. On **Yes**, **Present order** carries the matching `Order` in an `Optional`. On **No**, **Empty result** represents absence without weakening the result type.

```java
package com.example.generics;

import java.util.Optional;

import com.example.generics.LookupTypes.Order;
import com.example.generics.LookupTypes.OrderId;

public final class OrderDirectory {
    private final IndexedLookup<OrderId, Order> orders = new IndexedLookup<>();

    public void register(Order order) {
        orders.put(order.id(), order); // The key comes from the value.
    }

    public Optional<Order> find(OrderId id) {
        return orders.find(id);
    }
}
```

This is a local in-memory directory, not a repository or a shared service cache. It owns its lookup directly because nothing else needs to configure or share that instance. If the application later needs durable lookups, keep the domain-facing contract and replace the storage implementation; do not make callers manage map behavior.

You do not need to introduce a generic abstraction just because the language permits it. If the application only indexes orders and the domain method is the only reusable part, an `OrderDirectory` backed directly by a `Map<OrderId, Order>` may be simpler. Reach for a generic component when multiple callers genuinely need the same behavior and what varies is the type, not the validation rules, missing-value policy, or storage guarantees.

**Key points**
- Keep domain-facing methods specific and put reusable type relationships in the implementation.
- Derive keys from their values when callers should never choose them independently.
- Introduce generic code for shared behavior, not to hide different domain rules behind one API.
