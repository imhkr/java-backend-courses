# Packages, Access Modifiers and static

On Monday, the shipping team adds a second `Rate` class. One represents the price customers see at checkout. The other represents the price a carrier sends to the company. Both names make sense on their own. On Friday, a developer imports the carrier type into checkout and has to untangle the mistake during a release.

The shipping code has a second problem. Callers can reach its rounding helper directly, so one caller rounds before adding a surcharge and another rounds afterward. Both compile. They disagree by a cent on some orders.

Then a test changes the default surcharge to zero. The next test expects the normal surcharge and fails, but only when the two tests run in that order. The surcharge is a `static` field: changing it changed the value both tests read.

The fix is to give each `Rate` a distinct full name, expose one shipping operation instead of its internal steps, and store each surcharge on the object that uses it. A calculation with no object state can still be `static`; the configuration does not have to be.

**A package gives types a named group, an access modifier controls who may use a declaration, and `static` makes a member belong to a class rather than to an individual object.**

## Names and Boundaries

A *type* describes what kind of value a variable can hold or an expression can produce. A class or record declaration introduces a reference type. A *record* is a compact way to declare a type whose values are supplied at construction and exposed through named accessors. A *package* supplies the first part of a type's full name. The *simple name* is `Rate`; the *fully qualified name* is, for example, `com.example.checkout.Rate`. Java can distinguish two types with the same simple name because their full names differ.

An *import* lets a source file refer to a type by its simple name. It does not load the class, copy it into your package, or make an inaccessible type accessible. You cannot import both `Rate` types by name in one file. Import the one you use most and spell out the other where it appears.

An *access boundary* is a restriction on where code can refer to a declaration. After choosing the package, choose how much of its code callers should see. A *caller* is code that uses a type, reads a field, or invokes a method. Checkout needs to ask for a quote; it does not need to choose the rounding rule.

```mermaid
flowchart LR
    C["Checkout caller"] --> Q["QuoteService"]
    Q --> R["ShippingRules"]
    Q --> P["Checkout Rate"]
    A["Carrier adapter"] --> B["Carrier Rate"]
```

1. **Checkout caller** invokes **QuoteService**, the shipping operation it is allowed to use.
2. **QuoteService** calls **ShippingRules** inside the shipping package. Keeping the helper there lets shipping change the rule without making it a caller responsibility.
3. **QuoteService** returns **Checkout Rate**, the result type that the checkout code understands.
4. **Carrier adapter** uses **Carrier Rate** for carrier data. The two **Rate** types can share a simple name without representing the same thing.

Here are the two `Rate` types. In a typical source tree rooted at `src/main/java`, put each public type in its own file named after the type. Use the package components as directories: `com/example/checkout/Rate.java` and `com/example/carrier/Rate.java`. The `package` declaration gives each type its name; the matching directory layout helps the compiler, build tools, and people find it.

```java
package com.example.checkout;

public record Rate(long cents) {}
```

```java
package com.example.carrier;

public record Rate(String carrierCode, long cents) {}
```

The *access modifier* is a keyword such as `public` or `private`. When you omit it, the resulting access is called *package-private*. It is not a keyword. The following rules apply to class members such as fields and methods, and to constructors. A *constructor* is the declaration that initializes a new object.

| Access | Who may use it? |
|---|---|
| `private` | Code within the top-level class or interface that encloses the declaration, including code in its nested types. |
| Package-private | Code in the same package. |
| `protected` | Code in the same package, plus qualifying uses by subclasses outside the package. |
| `public` | Code that can access the type through which the member is used. A public member can be inherited from an inaccessible type; a public constructor requires access to its own class. |

An explicitly declared *top-level class* is declared directly in a source file, not inside another type or a block. It can be `public` or package-private, but not `private` or `protected`. A `public` member inside a package-private top-level class does not make that class directly accessible from another package. The examples use the *class path*, the locations Java searches for application classes and libraries; named modules can impose an additional boundary on access to public types.

Packages are not nested access scopes. `com.example.shipping` and `com.example.shipping.internal` are different packages. Moving `ShippingRules` into the second one means `QuoteService` can no longer call its package-private methods. Likewise, an import ending in `.*` does not import types from subpackages.

**Key points**
- A package is part of a type's name; an import only shortens how you write that name.
- Start with the narrowest access that works: `private` within a class, package-private for package collaborators.
- A shared package prefix does not grant shared access.

## Choose What Belongs to an Object

An *instance* is an object created from a class. An instance field gives each object its own slot for a value. An instance method runs with a particular object as its *receiver*, available in the method as `this`. In `cityQuotes.quote(1_022L)`, the receiver is the object referred to by `cityQuotes`.

A `static` field instead belongs to the class. A `static` method has no receiver and no `this`. It can still use an object passed as an argument, but it cannot read an instance field without saying which object to read it from. Choose between the two by asking where the operation gets its inputs, not by asking which form is shorter to call.

```mermaid
flowchart LR
    C["City QuoteService"] --> CS["City surcharge: 125 cents"]
    R["Rural QuoteService"] --> RS["Rural surcharge: 275 cents"]
    C --> H["ShippingRules.roundUpToNickel"]
    R --> H
```

1. **City QuoteService** reads **City surcharge: 125 cents** from its own instance field.
2. **Rural QuoteService** reads **Rural surcharge: 275 cents** from a separate instance field.
3. **City QuoteService** passes a total to **ShippingRules.roundUpToNickel**. The method rounds the argument without reading city configuration.
4. **Rural QuoteService** calls the same **ShippingRules.roundUpToNickel** method with a different total. Sharing code does not require sharing the surcharge.

`ShippingRules` is package-private because only shipping code should decide when rounding happens. Its method is `static` because the input it needs is already a parameter. Its private constructor prevents callers from creating an instance, and `final` on the class means it cannot be subclassed. On the constant field, `final` means the field cannot be assigned again after initialization.

```java
package com.example.shipping;

final class ShippingRules {
    private static final long CENTS_PER_NICKEL = 5L;

    private ShippingRules() {}

    static long roundUpToNickel(long cents) { // Package access, no receiver.
        long remainder = cents % CENTS_PER_NICKEL;
        return remainder == 0
                ? cents
                : Math.addExact(cents, CENTS_PER_NICKEL - remainder);
    }
}
```

`QuoteService` takes its surcharge through its constructor. This is *constructor injection*: the caller supplies a dependency or configuration value when it creates the object. A `private final` field keeps the surcharge out of the caller's reach and prevents reassignment. The example accepts only nonnegative cent amounts. `Math.addExact` throws `ArithmeticException` if a total cannot fit in a `long`, rather than silently wrapping to a different value.

```java
package com.example.shipping;

import com.example.checkout.Rate;

public final class QuoteService {
    private final long surchargeCents;

    public QuoteService(long surchargeCents) {
        if (surchargeCents < 0) {
            throw new IllegalArgumentException("Negative surcharge");
        }
        this.surchargeCents = surchargeCents; // One value per service.
    }

    public Rate quote(long baseCents) {
        if (baseCents < 0) {
            throw new IllegalArgumentException("Negative base rate");
        }
        long totalCents = Math.addExact(baseCents, surchargeCents);
        return new Rate(ShippingRules.roundUpToNickel(totalCents));
    }
}
```

The order matters. For a base of 1,022 cents and a surcharge of 125 cents, the total is 1,147 cents, which rounds up to 1,150. If the surcharge changes to 127 cents, the correct result is still 1,150. Rounding the base first and then adding the 127-cent surcharge gives 1,152. Keeping the helper out of the public API makes `quote` the supported operation and keeps that sequence in one place.

Use the class name when calling a static member: `ShippingRules.roundUpToNickel(totalCents)`. Java can allow a static call through an expression that denotes an object, but that spelling suggests the object matters when it does not. A *static import* can shorten the name further: `import static java.lang.Math.addExact;` would allow `addExact(...)`. In these snippets, keeping `Math.` makes the operation's owner easy to see.

**Key points**
- Use instance fields for values that vary from one object to another.
- Use a static method when the operation needs no implicit receiver.
- A package-private helper can share implementation without adding a public API.

## Under the Hood

Start with `cityQuotes.quote(1_022L)`. Before Java runs this line, `javac` resolves names using the source file's package and imports. It checks that the caller can access `QuoteService` and `quote`, then emits *bytecode*, the instructions the Java Virtual Machine (JVM) executes. Imports have done their job by then. The generated class file refers to classes and methods by their resolved symbolic names, not by a list of imports.

A *class file* holds bytecode and metadata. Its *constant pool* is a table that includes names and symbolic references; a symbolic reference identifies a target without being a direct reference to its runtime representation. For a method, it identifies a qualifying type, the method name, and a *descriptor*, the JVM spelling of the parameter and return types. The qualifying type can inherit the method rather than declare it. For `quote`, that descriptor is `(J)Lcom/example/checkout/Rate;`: `J` means `long`, and the return type is the checkout `Rate`. The binary names in source use dots; this class-file spelling uses slashes.

```mermaid
sequenceDiagram
    participant C as Caller
    participant V as JVM
    participant Q as QuoteService
    participant S as ShippingRules
    participant R as Rate
    C->>V: new QuoteService
    V->>Q: Run constructor
    C->>V: invokevirtual quote
    V->>Q: Pass receiver and base
    Q->>V: invokestatic roundUpToNickel
    V->>S: Initialize if needed
    V->>S: Pass total only
    Q->>R: Construct result
    Q-->>C: Return rate
```

1. **Caller** asks the **JVM** to create a `QuoteService`. If this is the class's first active use, class initialization happens before the new object is created.
2. The **JVM** runs the **QuoteService** constructor for that object. It checks the surcharge and writes the new object's field.
3. **Caller** reaches `invokevirtual quote`, the bytecode instruction for this instance call.
4. The **JVM** enters **QuoteService** with the receiver and base amount. The method reads the receiver's surcharge and adds it to the base.
5. **QuoteService** reaches `invokestatic roundUpToNickel`, which names a static method and supplies the total.
6. The **JVM** initializes **ShippingRules** if needed before invoking the method. This step establishes the class's initialization state even if the source has no executable static initializer.
7. The **JVM** enters **ShippingRules** with the total only. There is no receiver in this call; the method computes and returns a rounded amount.
8. **QuoteService** constructs a **Rate** from the rounded amount. The result holds the amount, not a reference to the quoting service.
9. **QuoteService** returns the rate to **Caller**, which can use it without accessing the shipping helper.

### Loading, Linking, and Initialization

*Loading* finds a class's definition and gives the JVM a runtime representation of it. A *class loader* is the component that provides or defines classes. The JVM distinguishes two classes with the same binary name if they have different defining class loaders. For these examples, the application classes are defined by the same loader, so each named class has one definition in that running application.

*Linking* makes a loaded definition usable. It includes verification, preparation, and resolution. Verification checks the class file and bytecode constraints. Preparation creates the static fields and gives them default values, such as zero for a `long` or `null` for a reference. Resolution turns a symbolic reference into a reference to the runtime target and checks access as required. Resolution need not happen for every reference at process startup; the JVM can resolve references as they are needed.

*Initialization* establishes the class's declared initial values and runs its executable static initialization code, if present. Java does not initialize every class on the application class path at startup. Creating an instance or invoking a static method can trigger initialization of the relevant class. Reading a static field normally can too, but reading a *constant variable* is an important exception: a `final` primitive or `String` initialized with a compile-time constant expression can have its value copied into the compiled code that uses it. `CENTS_PER_NICKEL` qualifies. Reading the copied `5L` is not what initializes `ShippingRules`; invoking its static method is.

This distinction matters if a library exposes `public static final` constants. Changing the value in the library does not update an already compiled caller that has the old value in its bytecode. Recompile affected callers, or expose a method instead if the value needs to be read from the installed library version at runtime.

### Calls, State, and Threads

In the JVM's execution model, a method call has a *frame*: a set of local variable slots and an operand stack, the latter holding values that instructions consume and produce. For `quote`, the locals include the receiver and `baseCents`. The `getfield` instruction reads `surchargeCents` from that receiver. For `roundUpToNickel`, the total is an argument, but there is no receiver slot. Ordinary reads and writes of non-inlined static fields instead use instructions such as `getstatic` and `putstatic`. Those instructions do not choose an object whose field to read or write.

The same calling thread performs both calls in the diagram. `static` neither starts a new thread nor makes calls run one at a time. Class initialization is different: the JVM coordinates it so only one thread performs initialization for a given class, and other threads that need that initialization wait for it to finish. This coordination does not serialize subsequent calls to static methods.

Access is not just a source-code convention. The JVM checks access when resolving references, too. Suppose a shipping library exposes a public method and an application compiles against it. If a later library release makes that method package-private without recompiling the application, an existing caller in another package can fail with `IllegalAccessError`. Narrowing access is a good design move before publishing an API; afterward, it can break deployed consumers.

### See It Yourself

After compiling the lesson sources into `out`, use `javap`, the JDK class-file disassembler. Then run the demo with class-initialization logging. The compile command is in the last section.

```bash
javap -classpath out -c -p com.example.shipping.QuoteService
javap -classpath out -c -p com.example.shipping.ShippingRules
java -Xlog:class+init=info -cp out com.example.app.QuoteDemo
```

In `QuoteService`, find `putfield` in the constructor, `getfield` in `quote`, and `invokestatic` for the rounding helper. In `ShippingRules`, look for the constant value in the method's instructions rather than a `getstatic` read of `CENTS_PER_NICKEL`. In the log, look for the application class names among the JDK classes. In the demo, `QuoteService` is initialized when it is first constructed; `ShippingRules` is initialized when the first quote reaches the rounding call.

**Key points**
- The compiler resolves source names and emits symbolic references; imports do not run.
- Loading, linking, and initialization are different events, and not all happen at startup.
- An instance call supplies a receiver; a static call does not.
- The JVM coordinates class initialization, not ordinary access to static state.

## Production Costs and Pitfalls

A *configuration value* is an input chosen for a particular deployment or use, rather than a rule fixed by the program. A surcharge is configuration if different stores or tests need different values. Putting it in a mutable static field makes every caller using that class definition share the same setting and lets one caller change another caller's behavior.

Here is the wrong shape. `private` prevents callers from assigning the field directly, but the public setter still lets any caller change it. The method naming and validation can look tidy while the ownership remains wrong.

```java
package com.example.shipping;

import com.example.checkout.Rate;

public final class SharedSurchargeQuotes {
    private static long surchargeCents = 125L;

    private SharedSurchargeQuotes() {}

    public static void setSurchargeCents(long newSurchargeCents) {
        if (newSurchargeCents < 0) {
            throw new IllegalArgumentException("Negative surcharge");
        }
        surchargeCents = newSurchargeCents; // Changes it for every caller.
    }

    public static Rate quote(long baseCents) {
        if (baseCents < 0) {
            throw new IllegalArgumentException("Negative base rate");
        }
        long totalCents = Math.addExact(baseCents, surchargeCents);
        return new Rate(ShippingRules.roundUpToNickel(totalCents));
    }
}
```

```mermaid
flowchart LR
    C["City request"] --> W["Set shared surcharge to 125"]
    W --> R["Rural request sets it to 275"]
    R --> Q["City request reads 275"]
    Q --> P["City quote returns 1300 cents"]
```

1. **City request** begins a quote for a 1,022-cent base.
2. **Set shared surcharge to 125** stores the city value in `SharedSurchargeQuotes`. The city request has not yet read it for the calculation.
3. **Rural request sets it to 275** between the city's setter call and quote call. Both requests write the same field.
4. **City request reads 275** in this possible execution. The quote has no city object from which to recover the correct setting.
5. **City quote returns 1300 cents** because 1,022 plus 275 is 1,297, which rounds up to 1,300. The expected city quote was 1,150 cents.

A *race* occurs when the result depends on how concurrent work is ordered. Here, the problem exists even if every read sees the most recent write. Making the field `volatile` gives it stronger cross-thread visibility guarantees, but it does not make “choose a surcharge, then calculate a quote” one indivisible operation. Locking each method separately would still leave a gap between the two calls. Locking the entire sequence would force unrelated quotes to wait for each other just to work around the wrong ownership model. Use two `QuoteService` objects instead.

The same code can fail without concurrent requests. A test sets the surcharge to zero and leaves it there. The next test in the same process sees zero. Adding cleanup can reduce the symptom, but two tests running in parallel can still interfere. Constructing a fresh service with the intended surcharge makes the test's inputs explicit and removes dependence on the previous test.

A different cost shows up when a static field is initialized by doing slow work. A declaration such as a static registry initialized from a file is not just a place to store the registry; it also picks *when* the file is read. If the first request triggers that class's initialization, that request pays the cost and other callers needing initialization can wait. If an ordinary exception escapes the initialization code, the triggering use can fail with `ExceptionInInitializerError`; subsequent active uses of that class definition can fail with `NoClassDefFoundError`. A transient configuration problem can therefore keep affecting that class even after the file is fixed. Load and validate required configuration explicitly when assembling the application, then pass the result to the services that need it.

Finally, `static final` does not automatically make an object unchangeable. If a final field holds a reference to a mutable list, you cannot assign another list to the field, but callers who can reach the original list may still add or remove elements. A primitive field such as `CENTS_PER_NICKEL` stores the value itself, not a reference to an object. For an object, check whether its contents can change and who holds a reference.

**Key points**
- Mutable static configuration couples independent requests and tests.
- Better visibility cannot turn a shared setting into per-request state.
- Keep slow or fallible setup out of class initialization when you need explicit timing and recovery.
- A final reference prevents reassignment, not mutation of the referenced object.

## What Packages, Access Modifiers and static Are NOT

```mermaid
flowchart LR
    B["Design question"] --> P["Can these classes collaborate?"]
    B --> A["Should this caller use the member?"]
    B --> S["Should the method have an implicit receiver?"]
    P --> G["Check the exact package"]
    A --> V["Choose an access level"]
    S --> O["Choose instance or static"]
```

1. **Design question** branches into three decisions. A name, an access policy, and state ownership solve different problems.
2. **Can these classes collaborate?** leads to **Check the exact package**. If the collaboration relies on package-private access, the package names must match exactly.
3. **Should this caller use the member?** leads to **Choose an access level**. Exposing a declaration is an API decision, not a side effect of putting its file in a particular directory.
4. **Should the method have an implicit receiver?** leads to **Choose instance or static**. An instance method has `this`; a static method can still receive objects as explicit arguments.

### A Package Is Not a Folder Permission

Moving a file to a directory named `internal` does not hide a public declaration. The access rules use declarations, not directory names. Changing the `package` statement, on the other hand, changes the type's identity and can remove access that a caller previously had. Keep package and directory names aligned, but design the boundary with access modifiers.

### Protected Is Not Public for Every Subclass

A *subclass* extends another class and can inherit its accessible members. Outside the declaring package, `protected` does not mean subclass code can use an instance member on any object of the base type. The reference used to qualify the access must have the accessing subclass's type or a subtype of that subclass. The restriction lets a subclass use the inherited member as part of its own implementation without giving it general access to all base-class objects.

```java
package com.example.shipping;

public class CarrierPolicy {
    protected long minimumCents() {
        return 500L;
    }
}
```

```java
package com.example.carrier;

import com.example.shipping.CarrierPolicy;

public final class RegionalPolicy extends CarrierPolicy {
    public long regionalMinimumCents() {
        return minimumCents(); // Uses the inherited member on this object.
    }

    public long peerMinimumCents(RegionalPolicy peer) {
        return peer.minimumCents(); // The receiver type is RegionalPolicy.
    }

    // A CarrierPolicy parameter would not allow peer.minimumCents() here.
}
```

If you merely want two classes in the shipping package to collaborate, prefer package-private access. Use `protected` when you intend to support a subclass using the member. That choice gives library consumers another way to depend on your implementation, so it carries a maintenance cost.

### Static Is Not a Single Object or a Speed Switch

A static method is callable without an instance; it does not create one shared instance for you. A static field can hold a reference to an object, but that storage choice does not ensure that no other object of that type exists. It also does not share data across processes. Two running shipping applications have separate JVMs; neither reads the other application's static surcharge.

Do not choose `static` to speed up quoting. The calls have different bytecode instructions, but that alone does not establish which one is faster in a real workload. Choose the form that represents the data correctly: rounding takes an amount, while quoting uses the surcharge of the service that receives the call.

**Key points**
- Package membership comes from the declaration, not from a folder's name.
- Outside the declaring package, `protected` instance access has a receiver restriction.
- `static` describes ownership and invocation, not object count or performance.

## Putting It All Together

The caller can use both rate types without confusing them. It imports checkout's `Rate` because that is the result type it uses most. It names the carrier type in full at the boundary, where the incoming carrier data enters the quote operation. The demo passes only the amount because this example has no carrier-specific pricing rule.

```mermaid
flowchart LR
    I["Carrier Rate: 1022 cents"] --> C["City QuoteService"]
    I --> R["Rural QuoteService"]
    C --> X["Checkout Rate: 1150 cents"]
    R --> Y["Checkout Rate: 1300 cents"]
```

1. **Carrier Rate: 1022 cents** supplies the base to **City QuoteService**. The caller passes `cents()` rather than treating a carrier record as a checkout result.
2. **Carrier Rate: 1022 cents** supplies the same base to **Rural QuoteService**. Neither service changes the carrier record.
3. **City QuoteService** adds 125 cents, rounds 1,147 cents up, and returns **Checkout Rate: 1150 cents**.
4. **Rural QuoteService** adds 275 cents, rounds 1,297 cents up, and returns **Checkout Rate: 1300 cents**.

```java
package com.example.app;

import com.example.checkout.Rate;
import com.example.shipping.QuoteService;

public final class QuoteDemo {
    private QuoteDemo() {}

    public static void main(String[] args) {
        com.example.carrier.Rate carrierRate =
                new com.example.carrier.Rate("PARCEL", 1_022L);

        QuoteService cityQuotes = new QuoteService(125L);
        QuoteService ruralQuotes = new QuoteService(275L);

        Rate cityRate = cityQuotes.quote(carrierRate.cents());
        Rate ruralRate = ruralQuotes.quote(carrierRate.cents());

        System.out.println("City: " + cityRate.cents() + " cents");
        System.out.println("Rural: " + ruralRate.cents() + " cents");
    }
}
```

Place each type in its own matching source file. From the project root on a Unix-like shell, compile the examples and run the demo with Java 25. The `-d out` option tells `javac` where to write the compiled classes. The `-cp out` option tells `java` where to find them.

```bash
find src/main/java -name '*.java' > sources.txt
javac --release 25 -d out @sources.txt
java -cp out com.example.app.QuoteDemo
```

```text
City: 1150 cents
Rural: 1300 cents
```

To verify the access boundary, temporarily add `import com.example.shipping.ShippingRules;` to `QuoteDemo.java` and rerun `javac`. Compilation fails because the top-level `ShippingRules` class is package-private. Remove the import and compile again. No runtime test is needed to prove that the normal source-level call is prohibited.

To verify state ownership, change the city constructor argument from `125L` to `0L`, then recompile and rerun. The city result becomes 1,025 cents because 1,022 rounds up to the next multiple of five. The rural result stays at 1,300 cents. That is the design check: a change to one service's configuration affects only that service's answers.

**Key points**
- Name types according to what they represent, and qualify a type when simple names collide.
- Expose the whole operation and keep implementation steps at narrower access.
- Share calculation code with `static`; keep independently configured values on separate instances.
