# Classes, Constructors and Initialisation Order

A Java service starts with a small configuration object named `DeliveryPolicy`. It holds two values: the name of a delivery route and the maximum number of attempts allowed for an order. The rule is simple: the route must contain text, and the limit must be between 1 and 10.

The first version creates an empty object and asks callers to fill it in. The startup code remembers both values. A test sets only the route. A new caller reads the object before setting the limit and gets `0`, a value nobody chose.

The team moves those checks into a constructor, the code that runs when a caller creates an instance. Now `new DeliveryPolicy("standard", 3)` returns a policy with both values set. If the caller supplies `0`, the constructor throws an exception and the expression returns no reference.

That fixes the missing value, but raises a deeper question: what can code read while the object is still being built? Every instance field, a variable that belongs to one object, has a default value before any of your setup code runs. Knowing when those defaults are replaced lets you reason about what a constructor can safely do.

**A class defines the state and behaviour of its instances, a constructor establishes an instance’s starting state, and initialisation order determines when each part of that state becomes available.**

## Make Valid Objects Easy to Create

A *class* defines a type and can declare fields and methods. A field holds state; a method performs an operation. An *instance*, also called an object, is one particular value of that class. Two `DeliveryPolicy` instances can have different routes and attempt limits even though they use the same method definitions.

A *reference* is a value that lets code access an object. In `DeliveryPolicy policy = new DeliveryPolicy("standard", 3)`, the variable `policy` holds a reference, not the object’s fields. The expression to the right of `=` has to finish successfully before Java assigns its result to `policy`.

An *invariant* is a rule an object promises to keep. For `DeliveryPolicy`, the route must be nonblank and the limit must be within range. Put those rules at the point all callers must pass through: the constructor. If you have several constructors, give them one place to enforce the rules.

```mermaid
flowchart TD
    A["Caller supplies route and limit"] --> B["Constructor checks both values"]
    B -->|"Both valid"| C["Caller receives policy"]
    B -->|"Either invalid"| D["Constructor throws"]
```
1. **Caller supplies route and limit:** The caller gives `DeliveryPolicy` the information it needs to be usable.
2. **Constructor checks both values:** The constructor rejects a missing or blank route and an attempt limit outside the allowed range.
3. **Caller receives policy:** When both values are valid, construction finishes and `new` returns a reference to the policy.
4. **Constructor throws:** When either value is invalid, `new` ends by throwing instead of returning a reference.

```java
package com.example.delivery;

import java.util.Objects;

public final class DeliveryPolicy {
    private static final int DEFAULT_MAX_ATTEMPTS = 3;
    private static final int MAX_ALLOWED_ATTEMPTS = 10;

    private final String route;
    private final int maxAttempts;

    public DeliveryPolicy(String route) {
        this(route, DEFAULT_MAX_ATTEMPTS);
    }

    public DeliveryPolicy(String route, int maxAttempts) {
        String cleanRoute = Objects.requireNonNull(route, "route").strip();
        if (cleanRoute.isEmpty()) {
            throw new IllegalArgumentException("route must not be blank");
        }
        if (maxAttempts < 1 || maxAttempts > MAX_ALLOWED_ATTEMPTS) {
            throw new IllegalArgumentException("maxAttempts must be between 1 and 10");
        }

        this.route = cleanRoute;
        this.maxAttempts = maxAttempts;
    }

    public String route() {
        return route;
    }

    public int maxAttempts() {
        return maxAttempts;
    }
}
```

A constructor has the same name as its class and declares no return type. Adding `void` would make it a method, not a constructor. In the two-argument constructor, `this` refers to the current instance, so `this.maxAttempts = maxAttempts` stores the parameter in the field rather than assigning the parameter to itself.

The two constructors are *overloads*: they have different parameter lists. `this(route, DEFAULT_MAX_ATTEMPTS)` calls the two-argument constructor on the **same** object. It does not allocate a second one. The route-only overload supplies a useful default; the other overload owns the validation and assignments.

The `private` fields cannot be accessed directly by callers outside the class. A `final` instance field can be assigned during construction but not reassigned afterwards. The two `static` constants belong to the class rather than to individual policies. The `final` modifier on the class means it cannot be extended; that is a separate use of the same keyword.

**Key points**
- Make required values constructor parameters, not a checklist of calls to make later.
- Use `this(...)` to share validation and assignment between constructor overloads.
- A failed constructor gives the caller an exception, not a partially configured result from `new`.

## Read Initialisation in Execution Order

Class-level and instance-level setup run on different schedules. A `static` field belongs to the class; an instance field belongs to each object. A *field initialiser* is an expression attached to a field declaration, such as `private int maxAttempts = 3`. An *initialiser block* is a block in the class body, outside any method or constructor. A block marked `static` runs during class initialisation; a plain block runs during instance construction.

A *superclass* is the class an instance’s class extends. Java constructs the superclass part of the object before running the subclass’s instance field initialisers and instance blocks. Within each class, instance field initialisers and instance blocks run in the order they appear in the source file. Constructors can appear anywhere in that file without changing that order.

```mermaid
flowchart TD
    A["First new for ObservablePolicy"] --> B["Static field then static block"]
    B --> H["Allocate instance; one-argument constructor delegates"]
    H --> C["Two-argument constructor calls Object constructor, which returns"]
    C --> D["Instance field then instance block"]
    D --> E["Two-argument constructor prints and returns"]
    E --> F["One-argument constructor prints and returns"]
    F --> I{"Was this the first construction?"}
    I -->|"Yes"| G["Second new for ObservablePolicy"]
    G --> H
    I -->|"No"| J["Done"]
```
1. **First new for ObservablePolicy** triggers class initialisation if it is the first active use.
2. **Static field then static block** runs the nonconstant static field initialiser first and the static block second, following source order.
3. **Allocate instance and delegate:** Java allocates the object. The selected one-argument constructor calls the two-argument constructor with `this(route, 3)` on the same object.
4. **Superclass constructor returns:** The two-argument constructor implicitly calls `Object`’s constructor and continues when it returns.
5. **Instance field then instance block** runs the field initialiser, then the plain block that modifies the same field.
6. **Two-argument constructor prints** after replacing the field’s value with the requested limit, then returns to the one-argument constructor.
7. **One-argument constructor prints** after its `this(...)` call returns, then returns to the caller.
8. **Second new for ObservablePolicy** repeats the instance construction sequence without repeating the static setup. After this second construction, the walkthrough ends.

```java
package com.example.delivery;

public final class ObservablePolicy {
    private static final String DEFAULT_ROUTE = announce("static field", "standard");

    static {
        System.out.println("static block");
    }

    private int maxAttempts = startingAttempts();

    {
        maxAttempts++;
        System.out.println("instance block: " + maxAttempts);
    }

    public ObservablePolicy(String route) {
        this(route, 3);
        System.out.println("one-argument constructor");
    }

    public ObservablePolicy(String route, int maxAttempts) {
        this.maxAttempts = maxAttempts;
        System.out.println("two-argument constructor: " + route + "/" + this.maxAttempts);
    }

    private static String announce(String stage, String value) {
        System.out.println(stage);
        return value;
    }

    private static int startingAttempts() {
        System.out.println("instance field");
        return 1;
    }

    public static void main(String[] arguments) {
        System.out.println("before first new");
        new ObservablePolicy("standard");
        System.out.println("before second new");
        new ObservablePolicy("express");
    }
}
```

There is one wrinkle when you run this class directly: the Java launcher initialises `ObservablePolicy` **before invoking its static `main` method**. The diagram shows what would happen if a separate caller’s first active use were `new`. In this program, it’s the invocation of `main`, so the static lines come even earlier:

```text
static field
static block
before first new
instance field
instance block: 2
two-argument constructor: standard/3
one-argument constructor
before second new
instance field
instance block: 2
two-argument constructor: express/3
one-argument constructor
```

Notice that the same field holds `1`, then `2`, then `3`. That makes an order demo useful, but it makes a real policy harder to read. If every constructor sets the limit from an argument, keep the assignment in the constructor. Use a field initialiser when it gives every instance the same meaningful starting value without needing constructor arguments.

One special case matters: a *constant variable* is a `final` variable of primitive type or type `String` initialised with a constant expression. The two integer constants in `DeliveryPolicy` qualify. Reading such a static constant does not itself trigger initialisation of its declaring class. `ObservablePolicy.DEFAULT_ROUTE` does not qualify: its value comes from a method call, even though that method returns a string literal.

**Key points**
- Static setup runs for a class; instance setup runs for each constructed object.
- Instance field initialisers and instance blocks run in source order after the superclass constructor returns.
- Constructor delegation does not repeat instance initialisers, and `main` runs after its declaring class is initialised.

## Under the Hood

Consider the line `new DeliveryPolicy("standard", 3)` in another class. At compile time, `javac` selects `DeliveryPolicy(String, int)` and writes *bytecode*, instructions for the Java Virtual Machine (JVM). At run time, those instructions create the object and invoke that exact constructor. Java does not look through the overloads again to decide which one fits.

A *class file* contains a **constant pool**, a table whose entries include symbolic references to classes and methods. A symbolic reference names a target without embedding a runtime memory address. The constructor reference records its declaring class, the JVM name `<init>`, and a *descriptor* that encodes its parameter types and JVM return type. For this overload the descriptor is `(Ljava/lang/String;I)V`: a `String`, an `int`, and `void`. The constructor returns no reference; the `new` expression produces one.

```mermaid
sequenceDiagram
    participant Caller
    participant JVM
    participant Init as Class setup
    participant Base as Object
    participant Policy as DeliveryPolicy
    Caller->>JVM: Execute new
    JVM->>Init: Ensure class is ready
    Init-->>JVM: Class is ready
    JVM->>JVM: Allocate with default fields
    JVM-->>Caller: new completes with a reference on the operand stack
    Caller->>JVM: Execute dup and push constructor arguments
    Caller->>JVM: Execute invokespecial
    JVM->>Policy: Invoke selected constructor
    Policy->>Base: Invoke superclass constructor
    Base-->>Policy: Return
    Policy->>Policy: Check values and assign fields
    Policy-->>JVM: Return without a value
    JVM-->>Caller: Use retained reference
```
1. **Caller** executes the JVM’s `new` instruction for `DeliveryPolicy`.
2. **JVM** asks **Class setup** to ensure the class is ready for use. If this is its first active use, class initialisation happens here; otherwise the JVM can proceed without repeating it.
3. **Class setup** reports that the class is ready. This diagram follows the successful path; an initialisation failure prevents construction.
4. **JVM** allocates the `DeliveryPolicy` object with default field values. At this point `route` is `null` and `maxAttempts` is `0`.
5. **JVM** retains a copy of the reference and puts the constructor arguments where the next instruction can consume them.
6. **JVM** invokes the selected constructor in **DeliveryPolicy**, passing the new instance as its receiver, the object to which the call applies.
7. **DeliveryPolicy** invokes the superclass constructor in **Object**. The source omits `super()`, so the compiler supplies that call.
8. **Object** returns. If `DeliveryPolicy` declared instance field initialisers or instance blocks, they would run now. It has none.
9. **DeliveryPolicy** checks the inputs and assigns both fields. If a check throws, the normal return path stops here.
10. **DeliveryPolicy** returns without a value. It has changed the object it received, not returned a new one.
11. **JVM** continues executing **Caller** with the retained reference. The next instruction can store it in a local variable, pass it to another call, or discard it.

### What Happens Once, and What Happens Per Call

Before a class can run, the JVM loads its class definition and links it. *Loading* finds or produces the class definition. *Linking* includes verification, which checks bytecode constraints, and preparation, which sets up static storage with default values. Linking also involves *resolution*, which finds the runtime targets for symbolic references; the JVM can defer resolution rather than resolving every reference up front. Loading a class is not the same as running its static setup.

Class initialisation assigns static constant variables their constant values and ensures the superclass has been initialised before running the class’s ordinary static field initialisers and static blocks. Where executable static setup is needed, `javac` emits a special method named `<clinit>`. In `ObservablePolicy` it contains the call to `announce` and the print from the static block. `DeliveryPolicy` has only static constant variables and needs no `<clinit>` for them.

This is usually work on the thread that first needs the class, where a *thread* is a path of execution through the program. It could be the startup thread or a request-handling thread. If two threads first use the same class concurrently, the JVM coordinates initialisation: one runs it and the other waits for the result. It does not run a second copy of the static block for the waiting thread.

Each `new` call does its own instance construction on the calling thread. At the bytecode level, that thread has a *frame* for the calling method, containing its local variables and an *operand stack*, a temporary work area for instructions. `new` puts a reference on that stack. `dup` makes a second copy of the reference, not of the object. The argument instructions push `"standard"` and `3`. Then `invokespecial` consumes one copy of the reference and the arguments to call `<init>`. The other copy remains for the caller to use after successful construction.

All instance fields start with the defaults of their types, including fields declared by a superclass. References start at `null`, numeric fields at zero, and `boolean` fields at `false`. This applies even to `final` fields before their construction-time assignments. Local variables are different: the compiler requires you to assign a local variable before reading it. A field’s default is a JVM guarantee, not a sign that your code has established its invariant.

### What Java 25 Allows Before `super(...)`

Java 25 allows a *constructor prologue*: statements before an explicit `super(...)` or `this(...)` call, subject to restrictions on how they can use the object under construction. An ordinary instance method call on that object is not allowed there. Checking a parameter is allowed and useful because it does not depend on unfinished instance state.

```java
package com.example.delivery;

class NamedRoute {
    private final String route;

    NamedRoute(String route) {
        this.route = route;
    }

    public final String route() {
        return route;
    }
}

public final class CheckedRoute extends NamedRoute {
    public CheckedRoute(String route) {
        if (route == null || route.isBlank()) {
            throw new IllegalArgumentException("route must contain text");
        }
        super(route.strip()); // Validate the argument before calling the superclass.
    }
}
```

Save this as `CheckedRoute.java`. If the input is blank, the prologue throws and `NamedRoute`’s constructor never runs. If the check succeeds, `NamedRoute` receives the cleaned route. This does not move ordinary instance field initialisers ahead of the superclass call. The old shortcut “the superclass constructor always runs before any subclass constructor code” is wrong in Java 25; the ordering guarantee for instance field initialisers and instance blocks still holds.

### See It Yourself

Save `DeliveryPolicy.java` and `ObservablePolicy.java`, then run these commands from the directory containing both files. The `-d out` option puts the compiled classes under `out` in their package directories. `javap -c -p` disassembles their bytecode and includes private members.

```bash
javac --release 25 -d out DeliveryPolicy.java ObservablePolicy.java
java -cp out com.example.delivery.ObservablePolicy
javap -classpath out -c -p com.example.delivery.ObservablePolicy
javap -classpath out -c -p com.example.delivery.DeliveryPolicy
```

In the disassembly of `ObservablePolicy.main`, find `new`, `dup`, the argument load, and `invokespecial`. Because `main` discards the result, look for `pop` after the constructor call. Then find `static {}` in the same listing: `javap` uses that label for the compiled class initialiser. In the two-argument constructor, the call to `Object` comes before the instance field setup. Finally, compare the two `DeliveryPolicy` constructors: the one-argument overload calls the two-argument overload, which calls `Object`.

**Key points**
- The compiler selects the constructor overload; the JVM executes that choice.
- Allocation provides default field values. Construction turns those defaults into useful state.
- `new` produces a reference; `<init>` returns no value.
- Java 25 allows restricted code before an explicit constructor call without moving ordinary instance initialisers.

## Keep Construction Predictable in Production

A constructor runs on whichever thread calls it. If it performs blocking I/O, such as a synchronous file read or network request, the caller waits for that operation. During startup, slow I/O delays readiness; during request handling, it adds latency on every construction. If many requests build the same object at once, they can all repeat the work or wait on the same dependency. Keep policy construction local: accept the input, validate it, and store it.

A less obvious problem is calling a method that a subclass can replace. An *override* is a subclass’s implementation of an inherited instance method. Java can dispatch a call to an override even while the superclass constructor is running. It uses the object’s actual class for method selection, not the class whose constructor is currently on the stack.

```mermaid
sequenceDiagram
    participant Caller
    participant Base as RouteTemplate
    participant Child as WarehouseRoute
    Caller->>Child: Start construction
    Child->>Base: Call superclass constructor
    Base->>Child: Call formatRoute
    Child->>Child: Read warehouseCode
    Child-->>Base: Throw NullPointerException
    Base-->>Child: Propagate NullPointerException to subclass constructor
    Child-->>Caller: Propagate NullPointerException, no reference returned
```
1. **Caller** starts creating a **WarehouseRoute**. Its `warehouseCode` field still holds the default `null`.
2. **WarehouseRoute** calls the **RouteTemplate** superclass constructor before assigning `warehouseCode`.
3. **RouteTemplate** calls `formatRoute`. Java selects the implementation in **WarehouseRoute**, because that is the class of the object being constructed.
4. **WarehouseRoute** reads `warehouseCode` and attempts to call `strip()` on it. The field still holds `null`.
5. **WarehouseRoute** throws `NullPointerException` back into the **RouteTemplate** constructor.
6. **RouteTemplate** does not catch the exception. It propagates through the **WarehouseRoute** constructor to **Caller**, which receives no reference from the failed `new` expression.

Here is the wrong way. The bug is not that the warehouse code is missing from the caller’s arguments. It is that the overriding method reads the field before the assignment runs.

```java
package com.example.delivery;

abstract class RouteTemplate {
    private final String label;

    RouteTemplate() {
        label = formatRoute(); // Calls the subclass before its fields are ready.
    }

    abstract String formatRoute();

    public final String label() {
        return label;
    }
}

public final class WarehouseRoute extends RouteTemplate {
    private final String warehouseCode;

    public WarehouseRoute(String warehouseCode) {
        this.warehouseCode = warehouseCode;
    }

    @Override
    String formatRoute() {
        return "warehouse-" + warehouseCode.strip();
    }
}
```

`new WarehouseRoute(" dc-7 ")` throws. Moving the assignment to an ordinary instance field initialiser would not solve the ordering problem: those initialisers also follow the superclass constructor. The simpler fix is to build the label from the constructor argument without calling a method on an unfinished object.

```java
package com.example.delivery;

import java.util.Objects;

public final class WarehouseRouteLabel {
    private final String label;

    public WarehouseRouteLabel(String warehouseCode) {
        String code = Objects.requireNonNull(warehouseCode, "warehouseCode").strip();
        if (code.isEmpty()) {
            throw new IllegalArgumentException("warehouseCode must not be blank");
        }
        this.label = "warehouse-" + code; // Use the checked input, not a callback.
    }

    public String label() {
        return label;
    }
}
```

`new WarehouseRouteLabel(" dc-7 ").label()` returns `"warehouse-dc-7"`. If you really need a superclass to store the label, pass the calculated label as a superclass constructor argument. Let the superclass store its input rather than ask a subclass to compute it halfway through construction.

A related mistake is *escaping `this`*: giving another object or thread access to the current instance before the constructor finishes. Registering `this` with a listener that may call back immediately can expose default values even on one thread. Starting a worker and handing it `this` can do the same across threads. A constructor that later throws cannot take back a reference it already handed out. Construct first, then register or start work from the code that receives the completed object.

The same cost discipline applies to static initialisation. If a static block contacts a remote service, one thread performs that call while other threads needing the class can wait. If the call fails and class initialisation ends with an exception, a later use does not retry that class’s initialisation. The first failing use can get `ExceptionInInitializerError`; later active uses of that class get `NoClassDefFoundError`. Put retryable startup work in explicit startup code, where you can decide how long to wait and what failure should mean.

**Key points**
- Do not call overridable methods from constructors, directly or through another method.
- Do not register, share, or start work with `this` before construction finishes.
- Keep blocking I/O and retryable startup work out of constructors and static initialisers.

## What Construction Is NOT

```mermaid
flowchart LR
    A["Need a usable policy"] --> B["Give each field a meaningful value"]
    A --> C["Declare the constructor callers need"]
    A --> D["Keep recovery outside construction"]
```
1. **Need a usable policy:** The goal is an object that fulfils its rules when the caller receives it.
2. **Give each field a meaningful value:** Follow the first branch to distinguish JVM defaults from values that mean something to the application.
3. **Declare the constructor callers need:** Follow the second branch to make the permitted ways to create the object explicit.
4. **Keep recovery outside construction:** Follow the third branch when creating a policy depends on work that can fail temporarily and needs a retry.

### Default Values Are Not Business Defaults

A limit of `0` is a language default for an `int` field. It is not a policy decision. A default attempt limit of `3`, by contrast, is a decision you can name and test. The route-only constructor in `DeliveryPolicy` expresses that decision; no caller needs to guess whether an omitted limit is deliberate.

You do not need to validate every field regardless of its origin. If a field is derived entirely from values the constructor has already checked, assign the derived result. Validate at the point where invalid input can enter, not at every internal assignment.

### A Default Constructor Is Not Any No-Argument Constructor

A *no-argument constructor* takes zero parameters. A *default constructor* is specifically the constructor the compiler supplies when an ordinary class declares no constructors. If you declare any constructor, the compiler stops supplying one. `DeliveryPolicy` has two declared constructors, neither of which takes zero arguments, so `new DeliveryPolicy()` does not compile.

In a subclass, the compiler-supplied constructor invokes `super()`, which must resolve to an accessible superclass constructor callable with no arguments. If that call is not valid, declaring no constructors does not rescue the class. Wherever callers should be able to create an object with no arguments, decide explicitly what usable state that call should produce. If there is no meaningful route without an argument, don’t add a no-argument constructor just for convenience.

### Successful Construction Is Not Successful Startup

A valid `DeliveryPolicy` proves that its route contains text and its limit is in range. It does not prove that the route exists in a remote system, that credentials work, or that an order can be delivered. Those checks involve dependencies beyond the policy object, and their answers can change after the object is built.

Keep the distinction in the error path. Reject `0` immediately rather than retrying the same invalid value. Handle a temporary network failure where the caller can choose a timeout, a retry, or a fallback. That makes it possible to test the policy without a network and to test recovery without constructing invalid policy objects.

**Key points**
- JVM defaults describe the state before your assignments, not the defaults your application intends.
- Declaring a constructor removes the compiler-supplied default constructor.
- A constructor establishes local rules; it cannot promise that an external dependency is ready.

## Putting It All Together

Return to the service that needed a route and an attempt limit. The startup code should read these values at the application boundary, the point where outside input enters the program. It then passes them to `DeliveryPolicy`. Once construction succeeds, the service can use the policy without first asking whether the fields have been filled in.

```mermaid
flowchart TD
    A["Startup code supplies input"] --> B["DeliveryPolicy checks input"]
    B -->|"Valid"| C["Use the completed policy"]
    B -->|"Invalid"| D["Caller reports the bad input"]
```
1. **Startup code supplies input:** The caller already has a route and either supplies a limit or chooses the route-only overload to request the default limit.
2. **DeliveryPolicy checks input:** Both overloads reach the two-argument constructor, which cleans the route and checks the range.
3. **Use the completed policy:** If the checks pass, the caller uses the normalised route and validated limit. No second setup call is required.
4. **Caller reports the bad input:** If a check fails, control returns by exception. This caller reports the reason instead of using an incomplete policy.

```java
package com.example.delivery;

public final class DeliveryPolicyDemo {
    public static void main(String[] arguments) {
        DeliveryPolicy standard = new DeliveryPolicy(" standard ");
        System.out.println(standard.route() + ": " + standard.maxAttempts());

        try {
            new DeliveryPolicy("express", 0); // Invalid input never yields a policy.
        } catch (IllegalArgumentException exception) {
            System.out.println("Invalid policy: " + exception.getMessage());
        }
    }
}
```

```text
standard: 3
Invalid policy: maxAttempts must be between 1 and 10
```

The demo catches the invalid input so you can see both paths in one run. A service that requires a valid policy should stop startup on that error rather than continue and discover it while serving an order.

When reading a new class, start with the constructor the caller selects. Follow any `this(...)` call to the constructor doing the shared work. Check what happens before and after `super(...)`, then read instance initialisers in source order. Finally, look for calls that might read a field too soon or let the object escape. That reading order explains both the ordinary case and the failure where a `final` field is still `null`.

**Key points**
- Pass required input at creation time and make optional defaults explicit.
- Follow constructor delegation, superclass construction, and instance initialisers to explain a field’s value.
- Hand the object to the rest of the application only after construction succeeds.
