# Inheritance and Polymorphism

The first payroll service at a forty-person company was one class. `Employee` held a name, a role string and a salary, and `monthlyPay()` was a `switch` over the role. It fit on one screen and shipped in a day.

Eighteen months later that class had eleven fields, five of which were null for any given person. `teamBonus` mattered only to managers, `onCallNights` only to engineers, `agencyName` only to contractors. The `switch` had nine arms, and every new role touched the constructor, the switch, the CSV export and two reports.

Then a contractor row arrived with a role string of `"CONTRACTOR "` — one trailing space from a spreadsheet import. The switch fell to its default arm and threw `IllegalStateException`. Payroll ran at 02:00, stopped at row 4,312, and nobody was paid that morning.

The fix was not a better switch or a trimmed string. The team split the class in four. `Employee` kept what every person has; `Manager`, `Engineer` and `Contractor` each kept their own fields and their own `monthlyPay()`. The loop that totals pay gained no new line when the contractor type appeared.

That loop is the part worth understanding. It was written when only two kinds of staff existed, it compiles against a single type, and it still pays a subclass written six months later — without being recompiled or re-tested. Inheritance gave the types a shared shape; polymorphism let the loop run the right code without knowing which shape it holds.

**Class inheritance lets a subclass specialise a superclass and reuse its inheritable members. With subtype polymorphism, a common class or interface type can refer to different objects, and a virtual call selects an implementation for the actual receiver, whether that implementation is overridden or inherited.**

## Why Inheritance Exists: One Shape, Many Roles

The problem is not that the class is big. It is that the class carries information that is only valid for some instances, and every branch of the `switch` has to agree with the fields the constructor set. Nothing in the compiler stops you from constructing an employee with a team bonus and no team.

```java
package com.example.oop;

import java.math.BigDecimal;

public class EmployeeBefore {
    private final String name;
    private final String role;
    private final BigDecimal baseSalary;
    private final BigDecimal teamBonus;
    private final int onCallNights;

    public EmployeeBefore(String name, String role, BigDecimal baseSalary,
                          BigDecimal teamBonus, int onCallNights) {
        this.name = name;
        this.role = role;
        this.baseSalary = baseSalary;
        this.teamBonus = teamBonus;
        this.onCallNights = onCallNights;
    }

    public BigDecimal monthlyPay() {
        return switch (role) {
            case "MANAGER" -> baseSalary.add(teamBonus);
            case "ENGINEER" -> baseSalary.add(BigDecimal.valueOf(onCallNights * 75L));
            case "CONTRACTOR" -> baseSalary;
            default -> throw new IllegalStateException("unknown role " + role);
        };
    }
}
```

The replacement has one class per role. The shared part moves up, and the differing part moves down into an override.

```java
package com.example.oop;

import java.math.BigDecimal;
import java.math.RoundingMode;

public class Employee {
    private final String name;
    private final BigDecimal baseSalary;

    public Employee(String name, BigDecimal baseSalary) {
        this.name = name;
        this.baseSalary = baseSalary;
    }

    public String name() {
        return name;
    }

    public BigDecimal baseSalary() {
        return baseSalary;
    }

    public BigDecimal monthlyPay() {
        return baseSalary.setScale(2, RoundingMode.HALF_UP);
    }

    @Override
    public String toString() {
        return getClass().getSimpleName() + "[" + name + ", " + monthlyPay() + "]";
    }
}
```

```java
package com.example.oop;

import java.math.BigDecimal;

public class Manager extends Employee {
    private final BigDecimal teamBonus;

    public Manager(String name, BigDecimal baseSalary, BigDecimal teamBonus) {
        super(name, baseSalary);
        this.teamBonus = teamBonus;
    }

    @Override
    public BigDecimal monthlyPay() {
        return baseSalary().add(teamBonus);
    }
}
```

```java
package com.example.oop;

import java.math.BigDecimal;

public class Engineer extends Employee {
    private final int onCallNights;

    public Engineer(String name, BigDecimal baseSalary, int onCallNights) {
        super(name, baseSalary);
        this.onCallNights = onCallNights;
    }

    @Override
    public BigDecimal monthlyPay() {
        return baseSalary().add(BigDecimal.valueOf(onCallNights * 75L));
    }
}
```

Four facts make this work. The `Manager` and `Engineer` constructors shown invoke `super(...)` before assigning their own fields. The `Employee` constructor assigns its own private final fields. `baseSalary()` is inherited unchanged, so subclasses read state they do not own. And only the part that differs — `monthlyPay()` — is written again.

Ask whether the new type can honour the existing type's contract. Every `Manager` can be used as an `Employee`; an `Engine` cannot be used as an `Engineer`. If the new type only needs another type's behaviour, consider composition.

```mermaid
flowchart TD
    A["New type could reuse data or behaviour"] --> B{"Can it honour the base contract, and does the base permit extension?"}
    B -- yes --> C["Consider extends"]
    B -- no --> D["Do not extend the base"]
    C -- if chosen --> E{"Does an overridable method need an implementation or different behaviour?"}
    E -- yes --> F["Override the method in the subclass"]
    E -- no --> G["Keep the inherited behaviour"]
    D -- if reuse is needed --> H["Consider holding a field and delegating to it"]
```

1. Shared data or logic is a reason to consider reuse, not a reason by itself to extend.
2. Check whether the new type can stand in for the existing type and whether the existing class permits extension.
3. Extending reuses eligible members. An object of the subclass contains the superclass's instance state, but private fields are not inherited as members of the subclass.
4. If inheritance is a poor fit and reuse is still needed, a field can provide the behaviour by delegation. Holding the field does not make the containing class a subtype of the field's type.
5. Keep suitable inherited implementations. Override an overridable method when its behaviour needs to differ. A concrete subclass must also have implementations for its abstract methods.
6. Virtual calls can select either an override or an inherited implementation.

**Key points**

- Inheritance models an "is-a" relationship; shared code alone is not a reason to extend.
- Put common state in the parent and let each subclass own its own fields.
- Subclass field initializers run after the superclass constructor returns. Java 25 also allows a constructor prologue to assign certain fields declared by the subclass before an explicit `super(...)` call.
- A subclass should be usable everywhere the parent is expected, without the caller checking its type.

## Polymorphism: One Loop, Many Behaviours

With the hierarchy in place, the question shifts from "what fields does this have" to "which code runs". Two payroll implementations show why the answer matters.

```java
package com.example.oop;

import java.math.BigDecimal;
import java.util.List;

public class PayrollV1 {
    public BigDecimal total(List<Employee> staff) {
        BigDecimal sum = BigDecimal.ZERO;
        for (Employee e : staff) {
            if (e.getClass() == Manager.class) {
                sum = sum.add(e.monthlyPay());
            } else if (e.getClass() == Engineer.class) {
                sum = sum.add(e.monthlyPay());
            }
        }
        return sum;
    }
}
```

```java
package com.example.oop;

import java.math.BigDecimal;
import java.util.List;

public class PayrollV2 {
    public BigDecimal total(List<Employee> staff) {
        BigDecimal sum = BigDecimal.ZERO;
        for (Employee e : staff) {
            sum = sum.add(e.monthlyPay());
        }
        return sum;
    }
}
```

`PayrollV1` dispatches `e.monthlyPay()` virtually, but only after an exact-class check. A `SeniorManager extends Manager` has runtime class `SeniorManager`, so it falls through both branches and is silently skipped. `PayrollV2` calls `monthlyPay()` on each element without filtering by runtime class, so it can handle subclasses written after it was compiled.

```java
package com.example.oop;

import java.math.BigDecimal;
import java.util.List;

public class PayrollDemo {
    public static void main(String[] args) {
        List<Employee> staff = List.of(
                new Manager("Ana", new BigDecimal("8000.00"), new BigDecimal("1200.00")),
                new Engineer("Bilal", new BigDecimal("6500.00"), 4));
        System.out.println(new PayrollV2().total(staff));
    }
}
```

The output is `16000.00`: 9200.00 for Ana, 6800.00 for Bilal. The loop calls `monthlyPay()` once per employee, then adds the result. It names neither concrete type.

```mermaid
classDiagram
    class Employee {
        -String name
        -BigDecimal baseSalary
        +monthlyPay() BigDecimal
    }
    class Manager {
        -BigDecimal teamBonus
        +monthlyPay() BigDecimal
    }
    class Engineer {
        -int onCallNights
        +monthlyPay() BigDecimal
    }
    class PayrollV2 {
        +total(List~Employee~ staff) BigDecimal
    }
    Employee <|-- Manager
    Employee <|-- Engineer
    PayrollV2 ..> Employee : calls monthlyPay
```

1. `Employee` is the closed triangle's top: it declares `monthlyPay()` once as the contract every subtype honours.
2. The hollow triangle points from `Manager` to its superclass, `Employee`. `Manager` inherits `name()`, `baseSalary()` and `toString()`. The private `name` and `baseSalary` fields remain state declared and accessed by `Employee`.
3. `Engineer` has the same arrow, so both classes are interchangeable wherever the parameter or variable type is `Employee`.
4. `Manager` and `Engineer` each declare their own `monthlyPay()`, which overrides the inherited one. The dashed arrow shows a dependency: `PayrollV2` uses `Employee` but does not own it.
5. `PayrollV2.total` takes `List<Employee>` and calls `monthlyPay()` on each element. The compiler resolves the accessible no-argument method using `Employee` and checks that its `BigDecimal` result can be passed to `add`.
6. At run time each element is a `Manager` or `Engineer` object, and the call lands on that class's version. The loop is unchanged when a third subclass arrives.

**Key points**

- A common class or interface type lets a caller use objects of different concrete types.
- At a virtual call, the receiver determines which implementation runs. That implementation may be inherited.
- Use `getClass() ==` when exact class identity is the rule and `instanceof` when subtypes should match. This payroll loop needs neither check.
- Adding a subclass should not require editing existing loops.

## Overriding, Hiding and Overloading

Overriding is a contract with rules the compiler enforces. Three of them are the ones people trip on: access, return type and checked exceptions.

```java
package com.example.oop;

public class Report {
    public Object render() {
        return "plain";
    }
}

class CsvReport extends Report {
    @Override
    public String render() {   // covariant return: String is narrower than Object
        return "csv";
    }
}
```

A covariant return type is allowed because `String` is an `Object`: callers expecting an `Object` still work. Going the other way — declaring `Object render()` in the subclass when the parent returns `String` — does not compile. Nor does narrowing access: a `public` parent method cannot be overridden as `protected`. An override can omit checked exceptions, but any checked exception it declares must be covered by the parent's declaration. Adding `throws IOException` where the parent declares no checked exceptions is a compile error: callers checked against the parent declaration are not required to catch or propagate it.

Fields and static methods follow different rules, and mixing them up is the classic beginner bug.

```java
package com.example.oop;

public class BaseCounter {
    public String label = "base";

    public static int limit() {
        return 10;
    }
}

class ChildCounter extends BaseCounter {
    public String label = "child";

    public static int limit() {
        return 20;
    }
}

class HidingDemo {
    public static void main(String[] args) {
        BaseCounter b = new ChildCounter();
        System.out.println(b.label);   // base  - fields are not polymorphic
        System.out.println(b.limit()); // 10    - static call uses the reference type
        ChildCounter c = (ChildCounter) b;
        System.out.println(c.label);   // child
        System.out.println(c.limit()); // 20
    }
}
```

Nothing here is an override. `ChildCounter.label` hides `BaseCounter.label`, and `ChildCounter.limit()` hides the static method of the same name. Both are resolved from the type of the variable at compile time, so the `BaseCounter` variable prints the base values even though the object is a `ChildCounter`. For a virtual instance call, the compiler selects the method signature and the receiver determines which implementation runs. Not every instance call is virtual.

Overloading is a separate compile-time decision. Overloads share a name but have distinct, non-clashing parameter signatures. Java uses the receiver's compile-time type to find candidates and the argument expressions to select an applicable overload. Changing only the return type cannot create an overload. If the selected signature is called virtually, runtime dispatch can still select an override.

| Declaration in the parent | What the child can do | What runs through a parent reference |
| --- | --- | --- |
| overridable instance method | override or inherit | the implementation selected for the receiver, which may be inherited |
| accessible non-final `static` method | hide with a compatible `static` method | parent version, selected at compile time |
| accessible field | hide | parent field, selected at compile time |
| `private` method | declare a separate method with the same signature | not callable without private access; a legal call to the parent's private method does not dispatch to the child method |
| inheritable `final` instance method | inherit or overload, but not override | the final implementation |

```mermaid
flowchart TD
    A["Compare same-named, non-generic methods in a subclass and its same-package parent"] --> B{"Same parameter types?"}
    B -- no --> C["Overloads if both methods are available to the caller"]
    B -- yes --> D{"Is the parent method private?"}
    D -- yes --> E["Separate declaration, not an override or hide"]
    D -- no --> F{"Is the parent method final, or is exactly one method static?"}
    F -- yes --> H["Compile error"]
    F -- no --> I{"Are return type, access and checked exceptions compatible?"}
    I -- no --> H
    I -- yes --> J{"Are both methods static?"}
    J -- yes --> K["Hide the parent method"]
    J -- no --> G["Override the parent method"]
```

1. This diagram compares ordinary non-generic methods in a subclass and its superclass in the same package.
2. Different parameter types can form an overload set when both methods are available. With generics, different source parameter lists can also clash after erasure.
3. A private parent method is not inherited or overridden. A same-signature child declaration cannot override or hide an inheritable final method, or switch between a static and an instance method.
4. Check return-type compatibility, access and checked exceptions. For ordinary methods, the return type must match or be covariant for reference types, access cannot narrow, and checked exceptions cannot broaden.
5. Compatible static methods hide; compatible instance methods override. There is no separate class-file marker for an ordinary override.
6. The compiler enforces compatibility without `@Override`. The annotation additionally rejects a declaration that does not actually override, such as a mistyped signature that would otherwise be a legal overload.

**Key points**

- Always write `@Override`; it converts a mistyped signature from a silent overload into a compile error.
- Overrides may widen access, narrow the return type and narrow checked exceptions — never the reverse.
- Field and static method selection use compile-time types. Private methods are subject to access rules and cannot be overridden.
- Overloading selects a signature at compile time. A virtual call to that signature can still dispatch to an override at run time.

## Under the Hood

Compilation records a symbolic call. The JVM loads and links classes, resolves the symbolic reference when needed, and selects an implementation when the call executes. HotSpot can also optimize the call in compiled code; a virtual call does not require JIT compilation.

For `e.monthlyPay()`, `javac` emits an instruction that loads the receiver onto the operand stack at run time, followed by `invokevirtual` with an index into the caller's constant pool. The `Methodref` names `Employee`, `monthlyPay` and the descriptor `()Ljava/math/BigDecimal;`. Here `Employee` is both the referenced class and the class that declares the method; a symbolic reference can also name a class that inherits the method. The instruction does not encode which implementation a particular receiver will select.

Linking includes verification and preparation. Symbolic reference resolution can be eager or deferred until a reference is used. In HotSpot's ordinary class dispatch model, the subclass vtable starts with the superclass's slot layout, and overrides replace inherited targets in the relevant slots. `Employee` has a slot for `monthlyPay`, and the same slot in `Manager` points to `Manager.monthlyPay`. The JVM specification does not require this table layout. HotSpot also uses interface dispatch tables for many interface calls. An entry can target an applicable default method, but the absence of a concrete class implementation does not by itself determine which default, if any, is selected.

For this interpreted `invokevirtual`, HotSpot uses the vtable index associated with the resolved call and the actual receiver's class. The symbolic reference determines which method signature is being dispatched; the receiver's class supplies the implementation for that signature.

```mermaid
sequenceDiagram
    participant P as PayrollV2 caller
    participant J as HotSpot interpreter
    participant M as Manager receiver
    P->>J: execute invokevirtual for Employee.monthlyPay
    opt call entry is unresolved
        J->>J: resolve the Methodref and cache dispatch information
    end
    J->>J: use the receiver class and resolved slot to select the method
    J->>M: invoke Manager.monthlyPay
    M-->>J: return BigDecimal 9200.00
    J-->>P: resume the caller with the result
```

1. The local variable `e` has static type `Employee` and holds a reference to a `Manager` object.
2. The caller's bytecode loads that reference onto the operand stack. `invokevirtual` refers to `Employee.monthlyPay`, not to the `Manager` override.
3. If the reference has not been resolved, the JVM resolves it. HotSpot can cache the slot in runtime metadata associated with the call entry. Reuse of that metadata avoids repeated symbolic resolution, not per-receiver dispatch.
4. The invocation consumes the receiver from the operand stack and uses its actual class, `Manager`.
5. The resolved slot in `Manager`'s vtable points to `Manager.monthlyPay`, so that method runs.
6. It returns `9200.00`, which `PayrollV2` adds to the running total.

HotSpot can use receiver profiles or class-hierarchy information to optimize virtual calls. If one target dominates, it may inline that target behind a receiver guard. It can also specialize for multiple targets or retain a virtual call. There is no universal three-type cutoff. A guard failure can take a fallback path or trigger deoptimization. Inlining can expose `baseSalary().add(teamBonus)` to further optimization, but neither inlining nor negligible dispatch cost is guaranteed.

```mermaid
flowchart TD
    A["javac emits invokevirtual with a Methodref"] --> B["JVM loads the caller"]
    B --> C["Load and link receiver class as needed; HotSpot sets up its vtable"]
    B --> D["Resolve the caller's Methodref when needed"]
    C --> E["Typical interpreted call: select by receiver class and resolved slot"]
    D --> E
    E -.-> F["HotSpot may optimize the call in compiled code"]
```

1. The constant pool records the referenced class, method name and descriptor, not a chosen override.
2. The branches show what dispatch needs, not a fixed loading and linking order across all classes.
3. Verification checks bytecode and operand-stack types. Method resolution, not the verifier, finds the referenced method and checks access. The method may be inherited rather than declared directly by the named class.
4. As part of ordinary HotSpot class linking, the receiver class gets its vtable layout and the targets for its inherited and overridden methods.
5. Resolution may already have happened when the call first executes. HotSpot can reuse cached dispatch information associated with the resolved reference.
6. In this interpreted example, the receiver class and resolved slot together identify the implementation.
7. HotSpot may inline or otherwise specialize the call; it may also retain dispatch.

### See It Yourself

Compile the classes, then run `javap -c -p -cp target/classes com.example.oop.PayrollV2`. The `invokevirtual #... // Method com/example/oop/Employee.monthlyPay:()Ljava/math/BigDecimal;` line shows the symbolic reference. It does not show which implementation a particular invocation selects.

Run `java -Xlog:class+load=info -cp target/classes com.example.oop.PayrollDemo` to see `Manager` and `Engineer` load. The demo constructs both objects before the payroll loop calls `monthlyPay()`, but the load log does not show when HotSpot builds their vtables.

`-XX:+PrintCompilation` logs JIT compilations. With `-XX:+UnlockDiagnosticVMOptions -XX:+PrintInlining`, HotSpot also logs inlining decisions for compiled code. The two-element demo may never make this call site hot enough to appear; repeat the workload if you want to inspect its compilation. In a debugger, break on `Manager.monthlyPay` and `Engineer.monthlyPay` to see the two targets this demo selects. The `Employee.monthlyPay` body can run when it is selected normally or when an override explicitly calls `super.monthlyPay()`.

**Key points**

- `invokevirtual` refers to a symbolic class, method name and descriptor. For the virtual call shown, the receiver determines which implementation runs.
- In HotSpot's ordinary vtable model, a subclass reuses inherited slots and replaces their targets for overrides.
- HotSpot can cache dispatch information after resolution. The JIT may specialize or inline the call, but neither is required.
- Static and private methods are not chosen by virtual dispatch. A final method cannot be overridden further, but a final override can still be selected through a superclass or interface call.

## Production Pitfalls

**Calling an overridable method from a constructor.** Dispatch still uses the receiver's actual class. A superclass constructor can therefore invoke an override before the subclass's field initializers and remaining constructor code have run. A read of a field that has not yet been assigned can observe its default value.

```java
package com.example.oop;

public class OrderBase {
    private final String id;

    public OrderBase(String id) {
        this.id = id;
        describe();          // virtual call during construction
    }

    public void describe() {
        System.out.println("base order " + id);
    }
}

class RushOrder extends OrderBase {
    private final int hours = 4;

    public RushOrder(String id) {
        super(id);
    }

    @Override
    public void describe() {
        System.out.println("rush order, deadline in " + hours + " hours");
    }
}

class ConstructorDemo {
    public static void main(String[] args) {
        new RushOrder("A-1");   // rush order, deadline in 4 hours
    }
}
```

The output is `rush order, deadline in 4 hours`. The field itself still contains `0` during the superclass constructor, but `private final int hours = 4` declares a constant variable. The print expression uses the compile-time constant instead of reading the field. To observe the constructor-order bug, change the initializer to `Integer.parseInt("4")`: the override will then read the field and print `0 hours` during `super(id)`. Avoid calling overridable methods during construction.

**Type checks that miss subclasses.** `PayrollV1` earlier used `getClass() ==`. Use `instanceof`, which is true for subclasses, and pattern matching to avoid a separate cast:

```java
package com.example.oop;

public class CastDemo {
    public static void main(String[] args) {
        OrderBase b = new OrderBase("A-2");
        if (b instanceof RushOrder rush) {
            rush.describe();
        } else {
            System.out.println("not a rush order");   // prints this
        }
    }
}
```

A direct cast `(RushOrder) b` would throw `ClassCastException` at run time; `instanceof` returns false instead, so the branch is skipped. Note also that `getClass() ==` and `instanceof` answer different questions: identity of the exact class versus "is this type or a subtype".

**The fragile base class.** A subclass can depend on the parent's method calls, not just its signatures. If `Employee.monthlyPay()` adds a helper call, it runs only on paths that execute the base implementation, such as an inherited call or an override that uses `super.monthlyPay()`. An override that replaces the base implementation does not acquire the helper call. The usual remedies are to declare classes `final` when they are not designed for extension, to prefer composition for reuse, and to keep the protected surface small.

```mermaid
flowchart TD
    A["Allocate RushOrder with default field values"] --> B["RushOrder constructor invokes super(id)"]
    B --> C["OrderBase assigns id and calls describe()"]
    C --> D["Virtual dispatch selects RushOrder.describe()"]
    D --> E["Prints the constant 4 without reading the hours field"]
    E --> F["OrderBase constructor returns"]
    F --> G["RushOrder field initializer assigns 4 to hours"]
```

1. Java allocates a `RushOrder` object and gives its instance fields default values.
2. In this example, the `RushOrder` constructor delegates to `OrderBase` without executing a prologue.
3. `OrderBase` assigns `id` and calls the overridable `describe()`.
4. The receiver is already a `RushOrder`, so dispatch selects `RushOrder.describe()`.
5. The `hours` field still holds `0`, but the print expression uses the compile-time constant `4`. With the nonconstant initializer described above, the expression would read the field and print `0`.
6. The `OrderBase` constructor returns to the `RushOrder` constructor.
7. The subclass field initializer runs and assigns `4` to `hours`.

| Pitfall | Symptom | Fix |
| --- | --- | --- |
| overridable call in constructor | override can observe default or partially initialized state | avoid the call during construction; use a factory for work that requires a constructed object |
| exact-class test where subtypes should match | subclasses skipped silently | `instanceof` with a pattern, or no type test when the shared method suffices |
| changed parent internals | behaviour changes on paths that execute the changed base code | document extension hooks, keep the protected surface small, and make classes final when extension is not intended |
| deep hierarchy | behaviour hard to trace | flatten, prefer composition |

**Key points**

- Avoid calling overridable methods from constructors: an override can observe a partially initialized object.
- Exact-class tests exclude subclasses by design. Use `instanceof` when subclasses should match.
- Changes to a base implementation can affect subclasses that execute it. Treat extension hooks and their call order as part of the contract.

## What Inheritance Is NOT

### Not a Generic Code-Reuse Tool

Extending a class to get one helper method ties two types together for the life of the code. If a `Report` needs the CSV formatting from `Exporter`, a field of type `Exporter` and one delegated call are enough; `extends` would also make every `Report` an `Exporter`, which is a lie the compiler will happily let other code rely on.

### Not Always a Concrete Base Class

Java allows only one direct superclass. Use an interface when unrelated types need to offer the same operation. An abstract superclass can share state and code while leaving some operations abstract. A concrete subtype must have an implementation for those operations, but it can inherit one rather than declare its own.

### Not a Guarantee That Every Call Is Virtual

Virtual calls select an implementation based on the receiver. Fields and static methods do not dispatch virtually, private methods cannot be overridden, and an explicit `super` call selects a superclass implementation. A final method cannot be overridden further, but a final override can still be the implementation selected by a virtual call through a superclass or interface type.

**Key points**

- Use inheritance for "is-a" and shared state, composition for "needs this behaviour".
- Interfaces define contracts and can supply default behaviour. Abstract superclasses can also share instance state and implementation.
- Static and private methods do not dispatch virtually. A final override can be selected virtually but cannot be overridden further.

## Putting It All Together

The whole lesson is two questions asked at two different moments. At design time: is every instance of this new type also an instance of the old one? At run time, given a call through a parent reference: which object is this, and therefore which code runs?

```mermaid
flowchart LR
    A["Design a new type"] --> B{"Can it honour the base contract, and does the base permit extension?"}
    B -- no --> C["Consider composition if reuse is needed"]
    B -- yes --> D["If extending, chain to a superclass constructor"]
    D --> E["Override where needed"]
    E --> F["Payroll calls monthlyPay through Employee"]
    F --> G["Virtual dispatch selects an implementation for the receiver"]
```

1. Check whether the proposed type can stand in for the base type and whether extension is allowed.
2. If you need only another object's behaviour, consider a field and delegation. Composition does not itself make the containing type a subtype of the component type.
3. If you choose `extends`, the constructor chain invokes a superclass constructor. The call can be an implicit `super()`; Java 25 also permits a prologue before an explicit `super(...)`.
4. Mark intended overrides with `@Override` and follow the access, return-type and checked-exception rules.
5. The payroll loop works with `List<Employee>` and needs no concrete-class test. Other operations can test types when their rules genuinely depend on them.
6. Virtual dispatch selects an implementation for the receiver, including an inherited implementation when there is no override.
7. That last step is the payoff, and it is what the payroll loop demonstrated: 16000.00 computed by a loop that never names `Manager` or `Engineer`.

Keep the hierarchy shallow, keep constructors free of overridable calls, declare classes `final` when extension is not intended, and let `@Override` catch signature mistakes at compile time.

**Key points**

- Inheritance is a design decision about types; polymorphism is the run-time consequence of it.
- Call through the parent type and let the object choose the method.
- Every extensible class is a contract: keep its protected surface small and its constructors inert.
