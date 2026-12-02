# Wildcards and PECS

A team writes a small reporting utility. It takes `List<Number>`, sums the elements, and passes its unit tests, because the tests build `List<Number>` values directly. The code is reviewed, merged, and forgotten.

Two weeks later the first real caller breaks. The repository returns `List<Integer>`, and `sumOfNumbers(ints)` refuses to compile. "It is a list of numbers," the caller says, looking at a list that plainly contains numbers.

One attempted fix is to change the parameter to `List<Integer>`. That compiles for this caller but rejects callers with `List<Double>`. Overloading on `List<Double>` or `List<Long>` does not work because all three parameter types erase to `List`. Giving each variant a different name would duplicate the same loop.

The same problem appears in reverse for a method that *writes*. `fillWithRange(List<Integer> sink, int from, int to)` cannot fill a `List<Number>` or a `List<Object>`, even though both can hold what it adds.

A second developer keeps one implementation per operation: `sumOfNumbers(List<? extends Number> values)` for reading and `fillWithRange(List<? super Integer> sink, ...)` for writing. The existing loops still work. The new signatures accept the numeric inputs and integer destinations discussed above; a destination still has to support `add` for the fill to succeed.

**A wildcard is a use-site type argument, written `?` with an optional `extends` or `super` bound, that tells the compiler which operations on a generic type are safe through this particular variable, parameter or return type without changing the underlying type at run time.**

## Why List<Integer> Is Not a List<Number>

Subtyping and generic instantiation do not compose. `Integer` is a subtype of `Number`, but `List<Integer>` is not a subtype of `List<Number>`. The two are unrelated types as far as the compiler is concerned, and there is no assignment between them. This property is called *invariance*, and generics chose it deliberately.

The reason is mutation. If `List<Integer>` were assignable to `List<Number>`, this would compile:

```java
List<Integer> ints = new ArrayList<>();
List<Number> numbers = ints;      // would be a hole in the type system
numbers.add(3.5);                 // a Double lands in a List<Integer>
Integer first = ints.get(0);      // ClassCastException on the read
```

Every reader of `ints` is entitled to assume its elements are `Integer`, because its declared type says so. Allowing a widening assignment would let that assumption be violated by a write through another reference. The compiler refuses the assignment instead, which costs you convenience and buys you a guarantee.

Arrays made the other choice. `Integer[]` *is* a `Number[]`, so the equivalent code compiles and fails at run time with `ArrayStoreException`. Generics were added after that decision had already been made, and the designers chose compile-time safety over symmetry with arrays.

The cost lands on API authors: a method written against the concrete element type accepts only that exact type argument. The wildcard relaxes the parameter without giving up the guarantee, because it does not claim the list *is* a `List<Number>`; it says the list is a list of *some* subtype of `Number`, and constrains what you may do with it accordingly.

```mermaid
flowchart TD
  A["Method takes List of Number"] --> B{"Caller passes a List of Integer"}
  B -->|"rejected"| C["javac: incompatible types"]
  A --> D{"Caller passes a List of Number"}
  D -->|"accepted"| E["The argument already has the required List type"]
  C --> F["Fix: accept List of ? extends Number"]
```

1. `A` is the original method, declared with the concrete type argument `List of Number`.
2. `B` tests the call that breaks: a caller holding a `List of Integer` variable.
3. `C` is what happens. javac rejects the call with `incompatible types: List<Integer> cannot be converted to List<Number>`, because invariance forbids the conversion.
4. `D` is the case that works today: the caller happens to hold a `List of Number`.
5. `E` shows why this call works: the argument already has type `List<Number>`. A subtype such as `ArrayList<Number>` also works; `List<Integer>` is not such a subtype.
6. `F` is the repair, which the next section develops: replace the exact argument with a bounded wildcard so any subtype becomes acceptable.

```java
package com.example.generics;

import java.util.ArrayList;
import java.util.List;

public class InvarianceDemo {

    // Accepts only a List<Number>. A List<Integer> is a different type.
    static double sumOfNumbers(List<Number> numbers) {
        double total = 0;
        for (Number n : numbers) {
            total += n.doubleValue();
        }
        return total;
    }

    public static void main(String[] args) {
        List<Number> numbers = new ArrayList<>();
        numbers.add(1);
        numbers.add(2.5);
        System.out.println(sumOfNumbers(numbers)); // 3.5

        List<Integer> ints = List.of(1, 2, 3);
        // sumOfNumbers(ints); // error: List<Integer> cannot be converted to List<Number>
    }
}
```

The commented line is the whole problem. Note that a *direct* call such as `sumOfNumbers(List.of(1, 2, 3))` compiles, because the compiler infers the type argument from the target parameter and picks `Number` for you. The failure occurs when the argument already has static type `List<Integer>`, as the repository result does in this example.

**Key points**

- `List<Integer>` and `List<Number>` are unrelated types; generics are invariant.
- Invariance exists so a write through one reference cannot violate the type argument seen by another.
- Arrays are covariant and pay with `ArrayStoreException`; generics pay at compile time instead.

## Three Wildcards and the PECS Rule

A wildcard replaces a concrete type argument at the point of use. There are three shapes, and each one answers a different question about what you may do with the value.

`? extends T` is an *upper bound*: the unknown element type is `T` or a subtype. Values read through the reference can be used as `T`. You cannot directly add an arbitrary non-null `T`, because the list might require a narrower type. For example, `List<? extends Number>` accepts `List<Number>`, `List<Integer>`, `List<Double>`, and `List<AtomicInteger>`. An `add(null)` call is type-correct, and operations such as `clear()` can also compile; whether they succeed depends on the list implementation.

`? super T` is a *lower bound*: the element type is some unknown supertype of `T`. Writing is safe, because every supertype of `T` can hold a `T`. Reading gives you only `Object`, because the compiler does not know how far up the hierarchy the caller went. `List<? super Integer>` accepts a `List<Integer>`, a `List<Number>`, or a `List<Object>`, and all three can receive an `Integer`.

The unbounded `?` is `? extends Object`. You can read elements as `Object` and you cannot add anything but `null`. Use it when the element type genuinely does not matter.

```mermaid
classDiagram
  class Number
  class Integer
  class Double
  class AtomicInteger
  Number <|-- Integer
  Number <|-- Double
  Number <|-- AtomicInteger
```

1. `Number` is the abstract superclass that owns `doubleValue()`, `intValue()` and the other conversions.
2. `Integer` extends `Number`; a `List of Integer` is one legal argument for `? extends Number`.
3. `Double` also extends `Number`; a `List of Double` is equally legal for the same parameter.
4. `AtomicInteger` extends `Number` directly, not through `Integer` — a detail people get wrong when they assume only the wrapper classes count.
5. So `List<? extends Number>` covers `List of Integer`, `List of Double` and `List of AtomicInteger`.
6. In the other direction, `List<? super Integer>` covers `List of Integer`, `List of Number` and `List of Object`, because each of those can store an `Integer`.

| Wildcard on a parameter | You may read elements as | You may add | Role |
| --- | --- | --- | --- |
| `? extends T` | `T` | only `null` | producer: you take values out |
| `? super T` | `Object` | any `T` or subtype | consumer: you put values in |
| `?` | `Object` | only `null` | you ignore the element type |

```java
package com.example.generics;

import java.util.ArrayList;
import java.util.List;

public class WildcardBasics {

    // Producer: reads only. Any list of a Number subtype is fine.
    static double total(List<? extends Number> values) {
        double sum = 0;
        for (Number value : values) {
            sum += value.doubleValue();
        }
        // values.add(Integer.valueOf(1)); // error: Integer is not a subtype of CAP#1
        return sum;
    }

    // Consumer: appends to a list that can accept Integer values.
    static void fillWithRange(List<? super Integer> sink, int from, int to) {
        for (int i = from; i < to; i++) {
            sink.add(i);
        }
    }

    public static void main(String[] args) {
        List<Integer> ints = new ArrayList<>(List.of(1, 2, 3));
        List<Double> doubles = List.of(1.5, 2.5);
        System.out.println(total(ints));     // 6.0
        System.out.println(total(doubles));  // 4.0

        List<Number> all = new ArrayList<>();
        fillWithRange(all, 0, 3);
        System.out.println(all);             // [0, 1, 2]
    }
}
```

The mnemonic is **PECS: Producer Extends, Consumer Super**. A parameter that produces values for your code takes `? extends T`. A parameter that consumes values from your code takes `? super T`. Use `List<T>` when a method must both accept a caller-supplied `T` and return an element as that same `T`. If it only rearranges existing elements, `List<?>` and a capture helper can suffice. If it inserts `T` but only needs to read elements as `Object`, `List<? super T>` can suffice.

Several JDK APIs illustrate this rule. `Collections.copy` is declared `<T> void copy(List<? super T> dest, List<? extends T> src)`. `Iterable.forEach` takes `Consumer<? super T>`. `Collections.max` takes `Collection<? extends T>` together with `Comparator<? super T>`. When your own API drifts from the pattern, callers feel it as friction.

**Key points**

- On `List`, `? extends T` reads as `T` but does not accept arbitrary `T` values for insertion; `? super T` accepts `T` and exposes reads as `Object`.
- PECS: producers use `extends`, consumers use `super`.
- Use `List<T>` when the API must tie a caller-supplied value and a retrieved element to the same `T`; use capture when rearranging elements of an unknown type.

## PECS in Practice

The clearest place to see the rule is a copy method. It reads from one list and writes to another, and the two sides have opposite variance requirements, which is why one signature carries both wildcards.

```java
package com.example.generics;

import java.util.ArrayList;
import java.util.List;

public class CollectionCopier {

    // PECS in one signature, matching java.util.Collections.copy.
    static <T> void copy(List<? super T> destination, List<? extends T> source) {
        for (T element : source) {    // read side: the source is a producer of T
            destination.add(element); // write side: the destination is a consumer of T
        }
    }

    public static void main(String[] args) {
        List<Integer> source = List.of(3, 1, 2);
        List<Number> destination = new ArrayList<>();
        copy(destination, source);
        System.out.println(destination); // [3, 1, 2]

        List<Object> objects = new ArrayList<>();
        copy(objects, source);
        System.out.println(objects);     // [3, 1, 2]
    }
}
```

Inference considers both arguments. A `List<Integer>` source gives the constraint `Integer <: T`, and a `List<Number>` destination gives `T <: Number`. `Integer` satisfies both; a `List<Object>` destination is valid as well. Without the wildcards the same method forces both lists to have the identical type argument:

```java
package com.example.generics;

import java.util.ArrayList;
import java.util.List;

public class RigidCopier {

    // Too narrow: both lists must share the exact same type argument.
    static <T> void copy(List<T> destination, List<T> source) {
        destination.addAll(source);
    }

    public static void main(String[] args) {
        List<Integer> source = List.of(1, 2);
        List<Number> destination = new ArrayList<>();
        // copy(destination, source); // error: inferred T cannot satisfy both lists
        copy(destination, List.<Number>of(1, 2)); // builds a list typed as List<Number>
    }
}
```

The workaround is worse than the error: the caller has to build a `List<Number>` of integers just to satisfy a signature that never needed that restriction.

```mermaid
flowchart TD
  A["A method takes a collection parameter"] --> B{"What does the method need from the element type?"}
  B -->|"read values as T"| C["List of ? extends T"]
  B -->|"insert T, with no typed reads beyond Object"| E["List of ? super T"]
  B -->|"read and insert arbitrary values of the same T"| F["List of T"]
  B -->|"ignore the type or rearrange existing elements"| G["List of ?, with capture if needed"]
```

1. `A` starts with a collection parameter.
2. `B` asks which operations need knowledge of the element type.
3. `C` uses `List<? extends T>` when the method needs to read elements as `T`.
4. `E` uses `List<? super T>` when the method needs to insert `T` and any reads can be treated as `Object`.
5. `F` uses `List<T>` when the method needs to read `T` and insert arbitrary values of that same type.
6. `G` uses `List<?>` when the type does not matter or when a helper can capture the type to rearrange existing elements.

**Key points**

- A copy-style method needs `List<? super T>` for the destination and `List<? extends T>` for the source.
- Using plain `T` on both sides blocks callers whose lists differ only by supertype.
- Use both bounds to express the transfer: the source element type must be assignable to `T`, and `T` must be assignable to the destination element type.

## Under the Hood

A wildcard does not create a separate runtime class, a per-call wrapper, or an element check at method entry. The compiler checks generic types and emits erased executable code, including casts where needed. It also records generic declarations in class-file metadata that reflection can read at run time.

javac parses the wildcard syntax and resolves its bound during type analysis. At `total(ints)`, it checks that `List<Integer>` is compatible with the formal parameter `List<? extends Number>`. When capture conversion is applied to a wildcard-typed expression in the method body, it introduces a fresh type variable whose upper bound here is `Number`. Diagnostics may name it `CAP#1`. A single capture has one identity, but separate uses of the same wildcard-typed variable can introduce different captures.

Then erasure. A parameterized type erases to its underlying declaration, dropping all type arguments. Thus `List<? extends Number>` and `List<? super Integer>` both erase to `java.util.List`. A type variable itself erases to the erasure of its leftmost bound, or `Object` if it has no explicit bound. The JVM descriptor for `total` is `(Ljava/util/List;)D`; its primitive `double` return type does not change.

The erased descriptor of `List.get(int)` is `(I)Ljava/lang/Object;`. The enhanced `for` loop in `total` instead calls `Iterator.next()`, whose descriptor is `()Ljava/lang/Object;`. javac emits `checkcast java/lang/Number` after retrieving each element in this loop. The cast checks whether a non-null object is assignment-compatible with `Number`; it does not inspect the list, and the JVM may optimize the check when it can prove the type.

The original generic signature is not thrown away. javac writes a `Signature` attribute into the class file recording `(Ljava/util/List<+Ljava/lang/Number;>;)D`. The JVM's verifier ignores it; reflection and tools read it. That is why `Method.getGenericParameterTypes()` can report the wildcard while `getParameterTypes()` reports plain `List`.

```mermaid
sequenceDiagram
  participant D as Developer
  participant J as javac
  participant B as ClassFile
  participant V as JVM
  D->>J: calls total with List of Integer
  J->>J: checks List of Integer fits List of ? extends Number
  J->>J: in the body, captured type has upper bound Number
  J->>B: writes erased return type double
  J->>B: Signature attribute keeps bound
  J->>B: checkcast Number before use
  V->>B: loads class and reads descriptor
  V->>V: iterator.next returns Object
  V->>V: checkcast Number passes
```

1. `D` supplies source code that declares `total` and calls it with a `List<Integer>`.
2. `J` checks that `List<Integer>` is assignable to `List<? extends Number>`.
3. When checking the method body, `J` can treat elements as `Number` because `Number` is the upper bound of the captured element type.
4. `J` emits `(Ljava/util/List;)D`: the parameter erases to `List` and the primitive return remains `double`.
5. `J` records the wildcard separately in the generic `Signature` attribute for reflection and tools.
6. `J` emits a loop that casts the `Object` returned by `Iterator.next()` to `Number`.
7. `V` loads the class file. Bytecode verification uses descriptors and other verification information, not the generic `Signature`.
8. When `total` runs on the example input, `Iterator.next()` returns an `Integer` through its `Object` return type.
9. The cast succeeds for that `Integer`. If heap pollution supplies a `String`, the cast throws `ClassCastException`.

```java
package com.example.generics;

import java.util.List;

public class ListSwapper {

    public static void swapFirstTwo(List<?> list) {
        // list.set(0, list.get(1)); // error: the retrieved value is not proven to match set's captured type
        swapHelper(list, 0, 1);       // the helper captures the type once
    }

    private static <T> void swapHelper(List<T> list, int i, int j) {
        T tmp = list.get(i);
        list.set(i, list.get(j));
        list.set(j, tmp);
    }
}
```

The commented line is the capture type in action. The `set` receiver has a captured element type, but the value obtained through the separate `get` expression is not known to have that same type. javac therefore rejects the call. The helper works because passing a `List<?>` to a method with parameter `List<T>` triggers capture conversion once, binding `T` to a single fresh variable that both the read and the write then use.

Erasure also explains an error that surprises people who try to overload on type arguments. `void print(List<String>)` and `void print(List<Integer>)` cannot coexist: both erase to `print(List)`, and javac reports a name clash before any code runs. Wildcards never change that, because they erase too.

### See It Yourself

Compile the class, then inspect the attribute and the cast directly:

```bash
javac -d target/classes -Xlint:unchecked src/main/java/com/example/generics/WildcardBasics.java
javap -v -p -c -classpath target/classes com.example.generics.WildcardBasics
```

The trimmed output for `total` has this shape (the constant-pool indices differ per build):

```bash
  static double total(java.util.List<? extends java.lang.Number>);
    descriptor: (Ljava/util/List;)D
    Signature: #29   // (Ljava/util/List<+Ljava/lang/Number;>;)D
    Code:
       ...
       invokeinterface #7,  1  // InterfaceMethod java/util/List.iterator:()Ljava/util/Iterator;
       invokeinterface #13, 1  // InterfaceMethod java/util/Iterator.next:()Ljava/lang/Object;
       checkcast     #17       // class java/lang/Number
```

Set a breakpoint on the `for` line in `total` and inspect the runtime class of `values`. It is `ArrayList` for the first call in this example; the second call uses a list returned by `List.of`. The object class does not encode the wildcard, although a debugger may separately show the declared parameter type. Compile a test containing an unchecked raw operation, such as assigning a raw `List` to `List<? extends Number>`, with `-Xlint:unchecked`. The warning identifies a boundary where the compiler cannot guarantee the claimed element type.

**Key points**

- Capture conversion introduces fresh type variables with bounds derived from the generic declaration and any explicit wildcard bounds. `extends` constrains the upper bound; `super` supplies a lower bound.
- Erased JVM descriptors omit type arguments. The compiler inserts casts where erased values must be used as more specific types, with or without wildcards.
- The generic declaration survives in `Signature` metadata for reflection and tools; it does not govern JVM dispatch or bytecode type checking.

## Production Concerns and Pitfalls

**Avoid wildcard return types when callers do not need the uncertainty.** A `List<? extends Number>` result does not let callers add arbitrary numbers or pass it to a `List<Number>` parameter. Return `List<Number>` if the API can honestly promise that element type. Use a wildcard when the unknown type is part of the contract, as in `Object.getClass()` returning `Class<?>`. Specify separately whether a returned list is mutable, an unmodifiable live view, or a snapshot.

**Use a named type parameter when you need to relate types or express a bound that a wildcard cannot.** Independent wildcard occurrences do not by themselves relate their element types. `void move(List<?> from, List<?> to)` does not say that elements from one fit in the other; `<T> void move(List<? extends T> from, List<? super T> to)` does. Even one parameter can need a named type variable to express an intersection bound.

**Consumers include comparators.** A comparator consumes two values. `Comparator<? super T>` lets callers use a comparator of a supertype without forcing `T` to widen. `Comparator<T>` instead requires the comparator's type argument to match `T`.

**An unmodifiable list can pass the type check and still reject a write.** `List.of(...)` returns an unmodifiable list. If its element type fits `List<? super Integer>`, it can be passed to that parameter, but any attempted `add` throws `UnsupportedOperationException`. The wildcard does not promise that the implementation supports mutation.

**Arrays are still covariant.** `Number[] slots = new Integer[1];` compiles, but `slots[0] = 3.5;` throws `ArrayStoreException` because the runtime component type is `Integer`. `new List<String>[10]` is illegal because `List<String>` is not reifiable. `new List<?>[10]` is legal: the array can store a `List<String>` in one slot and a `List<Integer>` in another, and the runtime store check rejects non-list objects.

```java
package com.example.generics;

import java.util.Comparator;
import java.util.List;

public class MaxFinder {

    // The comparator is a consumer, so it is typed ? super T.
    static <T> T max(List<? extends T> values, Comparator<? super T> order) {
        T best = values.get(0);
        for (T candidate : values) {
            if (order.compare(candidate, best) > 0) {
                best = candidate;
            }
        }
        return best;
    }

    public static void main(String[] args) {
        List<String> words = List.of("pear", "fig", "banana");
        Comparator<Object> byText = Comparator.comparing(Object::toString);
        System.out.println(max(words, byText)); // pear
    }
}
```

Replacing `Comparator<? super T>` with `Comparator<T>` makes `Comparator<Object>` force `T` to be `Object`. The shown `println` call still compiles, but `String best = max(words, byText);` would not. The comparator overload of `Collections.max` takes `Collection<? extends T>` and `Comparator<? super T>`. Its no-comparator overload declares `T extends Object & Comparable<? super T>`.

A wildcard does not itself add an object, allocation, or dispatch. An erased read can require a cast when its result is used as a more specific type, just as with `List<Number>`. A read used only as `Object` does not require that cast, and the JIT may eliminate a cast it can prove redundant. Capture can make compiler diagnostics harder to read.

```mermaid
flowchart TD
  A["New generic API signature"] --> B{"Must the signature relate types or express a special bound?"}
  B -->|"yes"| D["Name a type parameter, then choose variance for each use"]
  B -->|"no"| C["Choose each parameter type independently"]
  D --> C
  C --> E["Use extends for a typed source"]
  C --> F["Use super for a typed destination"]
  C --> G["Use an exact argument if both typed directions are required"]
  C --> H["Use an unbounded wildcard when the element type is irrelevant"]
```

1. `A` starts with the whole API signature.
2. `B` asks whether the signature needs a type relationship or a bound a wildcard cannot express.
3. `D` introduces a named type parameter when needed, even if the bound applies to only one parameter.
4. `C` considers what each parameter must let the method do.
5. `E` uses `? extends T` to read elements as `T`; `F` uses `? super T` to insert values of type `T`.
6. `G` uses an exact type argument when the method must both read and insert arbitrary values of the same exposed type.
7. `H` uses `?` when the element type need not be exposed; a capture helper can still rearrange existing elements.

**Key points**

- Prefer a concrete return type when the API can promise it; keep a wildcard when the unknown type is part of the contract.
- Name a type parameter to relate types or express bounds unavailable to wildcards.
- Preserve the result type with `Comparator<? super T>` and document whether a destination must support mutation.

## What Wildcards Are NOT

### Not a Runtime Type

There is no distinct runtime class for `List<? extends Number>`. The object may be an `ArrayList` or another implementation; changing the reference's declared type does not change `getClass()`. Java does not permit a wildcard as an explicit type argument in a class instance creation expression, so `new ArrayList<? extends Number>()` is illegal. `instanceof List<?>` is legal because `List<?>` is reifiable and tests whether the object implements `List`, not what its elements are. Java can also allow a non-reifiable `instanceof` target when the operand's static type makes the narrowing check type-safe, as in testing a `List<String>` expression against `ArrayList<String>`.

### Not a Substitute for a Type Parameter

A wildcard is anonymous and single-use. It cannot tie two parameters together, cannot appear as the return type of a method that must return the same type it consumed, and cannot be referenced twice in a signature. That is why `Collections.copy` names `T` and only then wraps it in wildcards on both parameters. If you find yourself trying to write `? extends T` in two places and expecting them to match, you want a type parameter.

### Not a Guarantee Against ClassCastException

The wildcard constrains what the compiler lets you do through that reference; it does not change the objects already in the collection. A raw `List` assigned into a `List<? extends Number>` variable produces an unchecked warning at the assignment, and the `checkcast` in the generated bytecode then throws when an offending element is read. The unchecked conversion defers the failure to the compiler-inserted cast at the read. The wildcard neither causes that nor prevents it. Suppressing the warning with `@SuppressWarnings("unchecked")` removes the evidence, not the risk.

```mermaid
flowchart TD
  A["Belief: a wildcard changes the runtime class"] --> B["Reality: List type arguments do not change the implementation class"]
  C["Belief: two wildcard occurrences guarantee the same type"] --> D["Reality: distinct occurrences do not establish type equality"]
  E["Belief: extends makes a collection immutable"] --> F["Reality: extends restricts typed insertion, not all mutation"]
```

1. `A` is the misconception that a wildcard gives an object a distinct runtime class.
2. `B` corrects it: `List` is an interface with multiple implementations. Type arguments are absent from JVM descriptors but can survive in declaration metadata for reflection.
3. `C` is the misconception that two wildcard positions must have the same unknown type.
4. `D` corrects it: separate wildcards do not establish equality. A named type parameter can express a relationship in the signature.
5. `E` is the misconception that `? extends` makes a collection immutable.
6. `F` corrects it: arbitrary non-null additions are restricted through that reference, but operations such as `clear()` or `remove(int)` remain type-correct, and another alias may support additions.

**Key points**

- Erased code sees the `List` interface; generic declaration metadata can still expose wildcards to reflection.
- Independent wildcard captures do not guarantee the same element type. Name a type parameter when the API needs to relate types while remaining generic.
- A wildcard reference is restricted, not the object behind it.

## Putting It All Together

The working rule is short: accept the widest type that still lets your method do its job, and return the narrowest type that is honest. Wide on the way in means wildcards with the direction given by PECS. On the way out, expose the most useful type the implementation can honestly promise, including a wildcard when the element type is intentionally unknown.

```java
package com.example.generics;

import java.util.ArrayList;
import java.util.List;

public class NumberReport {

    private final List<Number> values = new ArrayList<>();

    // Producer wildcard: any numeric list can be absorbed.
    void absorb(List<? extends Number> source) {
        values.addAll(source);
    }

    // Consumer wildcard: any list wide enough to hold a Number is acceptable.
    void copyTotalsInto(List<? super Number> target) {
        target.add(total());
    }

    double total() {
        double sum = 0;
        for (Number value : values) {
            sum += value.doubleValue();
        }
        return sum;
    }

    public static void main(String[] args) {
        NumberReport report = new NumberReport();
        report.absorb(List.of(1, 2));
        report.absorb(List.of(3.5));
        System.out.println(report.total());   // 6.5

        List<Object> out = new ArrayList<>();
        report.copyTotalsInto(out);
        System.out.println(out);              // [6.5]
    }
}
```

`absorb` accepts `List<Integer>` and `List<Double>` because both are producers of `Number` subtypes. `copyTotalsInto` accepts `List<Object>` because it is a consumer of `Number`. The internal field stays `List<Number>`, so the class's own bookkeeping keeps a concrete type and no capture types leak outward.

```mermaid
flowchart TD
  A["Designing the generic API"] --> B["Accept the widest type that works"]
  B --> C["Producers get ? extends T"]
  B --> D["Consumers get ? super T"]
  C --> E["Return the most useful element type the contract can promise"]
  D --> E
  E --> F["Test representative legal arguments and rejected directions"]
```

1. `A` is the moment you write a public signature.
2. `B` sets the governing principle: be permissive on input, because the method only needs the capability it actually uses.
3. `C` handles input parameters the method reads, using `? extends T`.
4. `D` handles input parameters the method writes, using `? super T`.
5. `E` reminds you to return the most useful type the contract can honestly promise. Usually that is a concrete element type callers can use directly; a wildcard is right only when the unknown element type is part of the contract.
6. `F` is the test that catches mistakes: every generic API should be exercised with the narrowest and widest legal argument, such as a `List of Integer` and a `List of Object`, not just the type it was written for.

A practical review checklist: does the signature reject a caller whose list differs only by a subtype or supertype? Does any parameter appear in the method body as both a source and a sink? Does any return type carry `?`? Does any consumer receive an immutable list in a test? These questions catch the most common wildcard defects during review.

**Key points**

- Use PECS for inputs and choose a return type that honestly exposes the result.
- Name a type parameter to relate positions or express a bound that a wildcard cannot.
- Test representative legal types and verify that unsafe type combinations are rejected.
