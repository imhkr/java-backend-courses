# Reflection

A billing service imports invoices from two partners. Both send `invoice_id` and `amount_cents`, but one feeds those values into an `InvoiceRow` record and the other into a `CreditRow` record. A record is a Java class whose declaration lists the named, typed values it carries. The team writes a separate converter for each record, even though both converters do the same work.

Then a third partner arrives. Its file calls the identifier `document_id`. The import team wants to declare that difference beside the record component instead of editing a converter that already handles several partners.

The first shared converter looks up the record’s constructor for every row. It works in a test. In production, a bad column declaration is discovered only when a file reaches the affected importer, and every valid row repeats the same lookup.

The revised design reads the declaration when the importer starts. It builds a small mapping plan once, then uses that plan for every row. The useful question is no longer “Can Java call a constructor by name?” It is “What should Java discover once, and what should it do for every row?”

**Reflection is the Java API for inspecting the structure of loaded types and using that information to access fields, invoke methods, or create objects at run time.**

## From Record to Mapping Plan

A `Class<T>` object represents a loaded Java type. For example, `InvoiceRow.class` gives you a `Class<InvoiceRow>` without asking you to look up a class by a string. From that object, you can ask whether the type is a record and obtain its components. A `RecordComponent` describes one component: it tells you its name, its type, and which annotations are available on it.

An annotation is a declaration that attaches information to a program element. Our `@Column` annotation supplies the incoming column name. `@Target(ElementType.RECORD_COMPONENT)` restricts where it can appear, and `@Retention(RetentionPolicy.RUNTIME)` keeps it available to reflection. Without runtime retention, the mapper could compile against the annotation but would not find it at run time.

```java
package com.example.billing;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

@Retention(RetentionPolicy.RUNTIME) // The mapper reads this at run time.
@Target(ElementType.RECORD_COMPONENT)
public @interface Column {
    String value();
}
```

```java
package com.example.billing;

public record InvoiceRow(
        @Column("invoice_id") String invoiceId,
        @Column("amount_cents") long amountCents) {

    public InvoiceRow {
        if (amountCents < 0) {
            throw new IllegalArgumentException("amountCents must be nonnegative");
        }
    }
}
```

The canonical constructor is the record constructor whose parameters match the component types in declaration order. In `InvoiceRow`, that means `String` followed by `long`. The compact constructor body above adds a business rule to that constructor. A reflective call reaches the same body as `new InvoiceRow("INV-42", 1250L)`; it does not bypass validation.

```mermaid
flowchart LR
    A["InvoiceRow.class"] --> B["Record components"]
    B --> C["Column names and types"]
    C --> D["Mapping plan"]
    A --> E["Look up canonical constructor by exact parameter types"]
    C -->|Ordered component types| E
    E --> D
    F["Input row"] --> D
    D --> G["InvoiceRow instance"]
```

1. `InvoiceRow.class` gives the mapper a type selected by application code, not by the incoming file.
2. From `InvoiceRow.class`, the mapper reads `Record components` in declaration order.
3. Each entry in `Record components` supplies `Column names and types`: the annotation identifies the input key and the component type selects a parser.
4. The mapper stores those `Column names and types` in the `Mapping plan`, preserving constructor argument order.
5. From `InvoiceRow.class`, and using the ordered component types from `Column names and types`, the mapper performs `Look up canonical constructor by exact parameter types`, then saves that constructor in the `Mapping plan`.
6. Each `Input row` goes to the `Mapping plan`, which reads and converts the named values.
7. The `Mapping plan` passes the converted values to the constructor and returns the `InvoiceRow instance` if validation succeeds.

Member lookup comes in two forms. A declared-member lookup searches the class itself and can find non-public members; finding a member is not permission to use it. A public-member lookup returns only public members; for methods and fields, it can include inherited members. Constructors are never inherited. Our mapper deliberately uses `getConstructor`, the public constructor lookup, because importing a row should not require private access.

Reflection also has exact lookup rules. For a `long` parameter, use `long.class`, not `Long.class`. The latter is the class for the boxed reference type. A boxed value can be unboxed for invocation, but the two class objects are different when you look up the constructor.

**Key points**
- `Class<T>` identifies the type; `RecordComponent` describes each declared component.
- An annotation read through reflection needs runtime retention.
- Constructor lookup uses the exact parameter types in declaration order.

## Build Once, Bind Many

For one fixed record, prefer a direct constructor call. It is shorter, and the compiler checks the number and types of arguments. It cannot catch a component rename or a swap of same-typed components at a positional call site. Reflection earns its place when several record types share the same mapping rule and the differences are already declared on those types.

The wrong way to share that rule is to prepare it for each row. This example delegates to the reusable mapper we will define next, but puts the discovery step in the hot path: the part of the program repeatedly executed while processing a file.

```java
package com.example.billing;

import java.util.Map;

public final class RebuildingInvoiceReader {
    public InvoiceRow read(Map<String, String> row) {
        return RecordRowMapper.forType(InvoiceRow.class).read(row); // Rebuilds per row.
    }
}
```

The right split is `forType`, called when wiring the importer, and `read`, called for each row. `forType` rejects a non-public record, a missing column name, a duplicate mapping, or an unsupported component type. `read` handles failures that depend on the data: a missing input value, a malformed number, or a constructor that rejects a value.

```mermaid
flowchart TD
    A["Importer startup"] --> B["Inspect type and find constructor"]
    B --> C{"Mapping valid"}
    C -->|No| D["Reject importer configuration"]
    C -->|Yes| E["Keep mapping plan"]
    E --> F["Read one input row"]
    F --> G["Convert and construct"]
    G -->|Success| H["Return record"]
    G -->|Failure| I["Report row failure"]
```

1. At `Importer startup`, application code chooses the supported record and calls `Inspect type and find constructor`.
2. `Mapping valid` checks the declaration and whether the mapper can use the constructor from its own access context.
3. On `No`, `Reject importer configuration` stops the importer before any file needs that mapping.
4. On `Yes`, `Keep mapping plan` retains the constructor and column bindings for reuse.
5. `Read one input row` runs against that retained plan; it does not repeat type inspection.
6. `Convert and construct` creates arguments from the row and invokes the constructor in the declared order.
7. On `Success`, `Return record` hands the constructed value to the importer.
8. On `Failure`, `Report row failure` passes the error to the caller, which can attach a file name and row number.

Here is the mapper. Its two supported types are intentional: text stays text, and a `long` must be a valid decimal integer. Add a conversion only when you have decided its input format and error behavior.

```java
package com.example.billing;

import java.lang.reflect.Constructor;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Modifier;
import java.lang.reflect.RecordComponent;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

public final class RecordRowMapper<T> {
    private record Binding(String column, Class<?> type) {}

    private final Constructor<T> constructor;
    private final List<Binding> bindings;

    private RecordRowMapper(Constructor<T> constructor, List<Binding> bindings) {
        this.constructor = constructor;
        this.bindings = List.copyOf(bindings);
    }

    public static <T> RecordRowMapper<T> forType(Class<T> type) {
        if (!type.isRecord() || !Modifier.isPublic(type.getModifiers())) {
            throw new IllegalArgumentException("Expected a public record: " + type.getName());
        }

        RecordComponent[] components = type.getRecordComponents();
        Class<?>[] parameterTypes = new Class<?>[components.length];
        List<Binding> bindings = new ArrayList<>();
        Set<String> seenColumns = new HashSet<>();

        for (int index = 0; index < components.length; index++) {
            RecordComponent component = components[index];
            Column column = component.getAnnotation(Column.class);
            if (column == null || column.value().isBlank()) {
                throw new IllegalArgumentException("Missing column on " + component.getName());
            }
            if (!seenColumns.add(column.value())) {
                throw new IllegalArgumentException("Duplicate column: " + column.value());
            }

            Class<?> componentType = component.getType();
            if (componentType != String.class && componentType != long.class) {
                throw new IllegalArgumentException("Unsupported component: " + component.getName());
            }

            parameterTypes[index] = componentType; // Exact type in declaration order.
            bindings.add(new Binding(column.value(), componentType));
        }

        try {
            Constructor<T> constructor = type.getConstructor(parameterTypes);
            if (!constructor.canAccess(null)) {
                throw new IllegalArgumentException("Constructor is not accessible: " + type.getName());
            }
            return new RecordRowMapper<>(constructor, bindings);
        } catch (NoSuchMethodException exception) {
            throw new IllegalArgumentException("No public canonical constructor: " + type.getName(),
                    exception);
        }
    }

    public T read(Map<String, String> row) {
        Object[] arguments = new Object[bindings.size()];
        for (int index = 0; index < bindings.size(); index++) {
            Binding binding = bindings.get(index);
            String value = row.get(binding.column());
            if (value == null) {
                throw new IllegalArgumentException("Missing value for " + binding.column());
            }
            if (binding.type() == long.class) {
                try {
                    arguments[index] = Long.parseLong(value);
                } catch (NumberFormatException exception) {
                    throw new IllegalArgumentException("Invalid integer for " + binding.column(),
                            exception);
                }
            } else {
                arguments[index] = value;
            }
        }

        try {
            return constructor.newInstance(arguments);
        } catch (InvocationTargetException exception) {
            Throwable cause = exception.getCause(); // The constructor itself threw.
            if (cause instanceof Error error) {
                throw error;
            }
            throw new IllegalArgumentException("Record constructor rejected the row", cause);
        } catch (ReflectiveOperationException exception) {
            throw new IllegalStateException("Cannot invoke the prepared constructor", exception);
        }
    }
}
```

`Class<T>` connects the selected type to `Constructor<T>` and to the return type of `read`. The caller gets an `InvoiceRow` without a cast. That does not make the input values statically typed: the mapper still parses strings and supplies an `Object[]`. Assigning a primitive `long` to an array slot boxes it as a `Long`; reflective invocation then unboxes it for the constructor.

`List.copyOf` freezes the binding list, and each call creates its own argument array. Workers can share the plan without sharing an argument buffer. The caller still owns the input map and must not mutate it while the mapper reads it.

**Key points**
- Inspect and validate the type once; parse and construct once per row.
- Keep the constructor and ordered bindings in the plan, not row data.
- Separate declaration errors from data errors so operators know what to fix.

## Under the Hood

There are two kinds of startup here. JVM class loading makes a type available to Java. Importer startup is an application decision: it is the moment you call `forType`. The JVM does not build our plan just because `InvoiceRow` exists. That work happens only when the application asks for it.

```mermaid
sequenceDiagram
    participant I as Importer
    participant M as Row mapper
    participant C as Class
    participant K as Constructor
    participant R as InvoiceRow
    I->>M: forType InvoiceRow
    M->>C: getRecordComponents
    C-->>M: Ordered components
    M->>C: getConstructor
    C-->>M: Public canonical constructor
    M->>K: canAccess
    K-->>M: Access allowed
    M-->>I: Prepared plan
    I->>M: read row
    M->>K: newInstance with arguments
    K->>R: Invoke canonical constructor
    R-->>K: Constructed instance
    K-->>M: Typed result
    M-->>I: InvoiceRow instance
```

1. `Importer` calls `Row mapper` with `forType` and the class object for `InvoiceRow`. Nothing in a file chooses the target class.
2. `Row mapper` calls `Class.getRecordComponents`; `Class` returns the ordered components. The mapper reads each component and its `@Column` annotation, then records the column and type.
3. `Row mapper` calls `Class.getConstructor` with the ordered type array. `Class` returns the `Public canonical constructor` that matches those types.
4. `Row mapper` calls `Constructor.canAccess` with `null` because constructors have no existing receiver. `Constructor` reports that access is allowed from the mapper.
5. `Row mapper` gives `Importer` the `Prepared plan`, retaining the constructor and immutable bindings for later calls.
6. For a data row, `Importer` calls `Row mapper.read`. The mapper makes an argument array, reads the named values, and parses numbers on the calling thread.
7. `Row mapper` calls `Constructor.newInstance` with that array. Reflection checks access under its normal rules and adapts the values to the formal parameter types.
8. `Constructor` invokes the canonical constructor on `InvoiceRow`. The record validates `amountCents`; on this success path, construction completes and produces a `Constructed instance`.
9. `Constructor` returns the `Typed result` to `Row mapper`, which returns the `InvoiceRow instance` to `Importer`.

A class file contains the structure this lookup needs. For a record, it includes a `Record` attribute describing the components, along with their descriptors and, for our annotation, runtime-visible annotation data. A descriptor is the class-file spelling of a type: `J` denotes `long`, and `Ljava/lang/String;` denotes `String`. The constructor also has a descriptor. Reflection obtains this information from the loaded type; it does not parse the Java source or infer an argument order from your map.

The JVM distinguishes **loading**, which makes a type available, from **initialization**, which runs its static initializers and static field initialization. Evaluating `InvoiceRow.class` is not a request to initialize `InvoiceRow`. Neither is looking up its constructor. Invoking the constructor through `newInstance` does initialize the class if necessary before creating the instance. If another thread is already initializing that class, the calling thread can wait for it; that is a JVM initialization rule, not a worker thread created by reflection. Keep static initialization free of avoidable I/O, especially in types you construct on demand.

Lookup and invocation do different work. `getConstructor` matches the exact formal parameter types. `newInstance` checks whether the supplied values can be passed to those parameters using reflection’s supported conversions. It can unbox a `Long` for `long`, but it will not interpret the text `"1250"` as a number. That is why the parser belongs before the call. Passing a string directly to a `long` parameter fails with `IllegalArgumentException` before the constructor body runs.

If the constructor body throws, reflection reports it as an `InvocationTargetException` whose cause is the original failure. For a negative amount, the distinction is concrete: invocation succeeded in reaching the constructor, but the constructor rejected the input. Our mapper preserves that cause. It rethrows an `Error` from the constructor rather than reporting it as a bad row. A failure to initialize the class is a separate failure from a thrown constructor body.

In Java 25, OpenJDK implements core reflective invocation using method handles in normal operation. A method handle is a typed reference to an executable operation. You do not need to construct one to use this mapper: `Constructor` is the public API, and `newInstance` still has its documented access, argument, and exception behavior. Avoid building a performance argument around older descriptions of reflection that assume repeated calls switch to generated bytecode accessors. Measure the implementation and call shape you actually deploy.

### See It Yourself

Save each public type in a matching file under `src/com/example/billing`. Compile the lesson sources and inspect the record’s class file:

```bash
javac -d out src/com/example/billing/*.java
javap -classpath out -p -v com.example.billing.InvoiceRow
```

In the `javap` listing, find the `Record` attribute, then the `RuntimeVisibleAnnotations` entry for each component. Look for the canonical constructor descriptor `(Ljava/lang/String;J)V`: the argument types are `String` and `long`, in that order. The trailing `V` is the class-file return descriptor for a constructor, even though the reflection API returns the newly created object.

Run the demo in the last section with breakpoints on `RecordRowMapper.forType`, the `constructor.newInstance(arguments)` line in `read`, and the validation line of `InvoiceRow`. The plan-building breakpoint is hit once. The invocation and validation breakpoints are hit for each of the demo’s two rows, including the rejected one. On that second row, inspect `InvocationTargetException.getCause()` in the catch block to see the original validation error.

**Key points**
- Class literals and metadata lookup do not initialize the target class; constructor invocation can.
- Lookup uses exact types; invocation adapts supported argument values and wraps target exceptions.
- Normal reflection calls run on the calling thread, including the constructor body.

## Production Boundaries

Treat a reflective mapper as a controlled boundary between file data and application code. Application code selects the class; the file provides column values. Letting a file supply a Java class name changes that contract: it allows the file to influence what code is loaded or constructed. If a file needs to select its format, use a fixed registry that maps format names such as `invoice-v1` to plans the application has already validated.

Java modules add another boundary. A package exported by a named module makes its public API available to other modules that can read it. Opening a package allows deeper reflective access, including access to non-public members under the module rules. Exporting and opening are different decisions. This mapper only needs public access, so model packages should expose the public record contract where needed; the mapper should not ask to open a package just to import data.

```mermaid
flowchart TD
    A["Application selects record"] --> B["Look up public constructor"]
    B -->|Found| C{"Constructor accessible"}
    B -->|Not found| E["Fail during importer startup"]
    C -->|Yes| D["Retain validated plan"]
    C -->|No| E
    E --> F["Fix public contract or use adapter"]
```

1. `Application selects record` establishes which type the importer is allowed to construct.
2. `Look up public constructor` searches for the canonical signature without requesting private access. If lookup throws `NoSuchMethodException`, the mapper reports a configuration error.
3. If lookup succeeds, `Constructor accessible` checks reflective access from the mapper’s caller context, including the declaring class’s accessibility and the module boundary.
4. On `Yes`, `Retain validated plan` keeps the public constructor for future rows.
5. If lookup fails or the constructor is inaccessible, `Fail during importer startup` exposes the configuration problem before the file is processed.
6. `Fix public contract or use adapter` means either expose the intended public API or write a typed adapter where that API is already visible. It does not mean retry with broader privileges.

The wrong fix for an inaccessible constructor is to assume `setAccessible(true)` overrides every boundary. The first method below shows that mistake. The second keeps public access as part of the contract. For this comparison the constructor has no parameters; the record mapper uses the same public-access rule with the actual component types.

```java
package com.example.billing;

import java.lang.reflect.Constructor;

public final class ConstructorAccess {
    private ConstructorAccess() {}

    public static <T> T forceAccess(Class<T> type) throws ReflectiveOperationException {
        Constructor<T> constructor = type.getDeclaredConstructor();
        constructor.setAccessible(true); // Wrong: assumes deep access is allowed and intended.
        return constructor.newInstance();
    }

    public static <T> T usePublicConstructor(Class<T> type)
            throws ReflectiveOperationException {
        Constructor<T> constructor = type.getConstructor(); // Require a public entry point.
        return constructor.newInstance();
    }
}
```

`setAccessible(true)` requests suppression of Java language access checks. When the module rules do not permit that suppression, it can throw `InaccessibleObjectException`; retrying the same request does not change those rules. Even where deep access is permitted, depending on a private constructor couples you to a detail its owner may change without treating it as a public API change.

Under load, inspect the costs that remain after preparation. Each row still needs map lookups, parsing, an argument array, possible boxing, and an invocation. A bad row also creates exceptions. If a partner sends an entire file in the wrong format, logging a stack trace for every row can become more expensive than rejecting the data. Count failures, retain a bounded sample with row numbers, and stop processing at a threshold set by the import contract. Avoid recording raw billing data in diagnostic logs.

Keep plan lifetime tied to importer lifetime. A plan holds a `Constructor`, which refers to its declaring class. A process-wide cache that keeps a plugin’s plan after unloading the plugin can keep its classes and class loader reachable. A class loader is the JVM component that defines or obtains classes; loaders often separate successive deployments or plugin versions. A fixed set of plans owned by the importer is simpler than a global cache and gives you a clear point to release those references.

Before optimizing invocation, compare it with a direct constructor call using representative input. Measure successful files and files with bad rows separately. If parsing or error logging dominates, changing the invocation mechanism will not fix throughput. If reflection is the measured bottleneck in a stable, high-volume path, a handwritten mapper is a reasonable trade: more source code, less runtime discovery, and more compiler checking.

**Key points**
- Let application configuration choose types and let input supply values only.
- Treat public accessibility as a contract; do not silently fall back to deep access.
- Bound error reporting and keep plan lifetime aligned with importer lifetime.

## What Reflection Is NOT

Reflection is a solution to runtime discovery, not a substitute for every abstraction that works with multiple types. The quickest way to decide is to ask what you already know when you write the code and what you need the implementation to guarantee.

```mermaid
flowchart TD
    A["Choose a construction technique"] --> B{"Target known in source"}
    B -->|Yes| C["Direct call or typed factory"]
    B -->|No| D{"Declared structure sufficient"}
    D -->|Yes| E["Inspect type once"]
    D -->|No| F["Supply explicit schema"]
```

1. `Choose a construction technique` begins with the information the caller already has, not with a preference for a particular API.
2. `Target known in source` asks whether the caller already knows the concrete constructor or can receive a typed factory, an object or function that creates the value.
3. On `Yes`, `Direct call or typed factory` gives the compiler a signature it can check.
4. On `No`, `Declared structure sufficient` asks whether the type’s visible metadata, combined with the mapper’s rules, fully describes the work.
5. On `Yes`, `Inspect type once` builds the reusable plan without repeating discovery for every input.
6. On `No`, `Supply explicit schema` provides information the type cannot supply on its own, such as allowed values or the meaning of a numeric field.

### Not a Replacement for a Typed Factory

If code already knows how to construct an invoice, give callers that operation as a typed function. A `BiFunction` accepts two arguments and returns one result; this factory uses it to express construction without looking up any members. The method reference `InvoiceRow::new` is checked against the declared function type by the compiler.

```java
package com.example.billing;

import java.util.function.BiFunction;

public final class InvoiceFactories {
    private InvoiceFactories() {}

    public static BiFunction<String, Long, InvoiceRow> invoiceFactory() {
        return InvoiceRow::new; // The compiler checks the constructor signature.
    }
}
```

A typed factory does not discover `@Column` values or parse text. That is a benefit when the caller already owns the mapping and needs only to choose the construction operation. If a fixed set of partners has materially different validation and parsing rules, separate typed adapters may be clearer than a mapper that gradually acquires a language for declaring special cases.

### Not a Way to Recover Every Generic Type

Type erasure means that many generic distinctions are not part of an object’s runtime class identity. A field declared as `List<String>` may retain its declared generic signature, so `Field.getGenericType()` can describe that declaration. But an ordinary `ArrayList` instance does not reveal whether the variable that originally held it was declared as `ArrayList<String>` or `ArrayList<Long>`. Inspecting the elements does not establish a dependable contract either; the list could be empty.

Our mapper avoids that problem by accepting only two concrete component types. To support a component such as `List<String>`, you would need to define the input representation and handle generic metadata where available. Discovering the nominal element type does not tell you how the partner escapes a comma or represents a missing item.

### Not a Data Validation Framework

Reflection can find a constructor and call it. It cannot decide that an invoice identifier is required, that cents cannot be negative, or that an extra input column should be rejected. The sample mapper rejects missing values and malformed integers. The constructor rejects negative amounts. The mapper ignores extra keys because its explicit job is to read the columns it knows.

Those choices are separate. If your file format forbids extra columns, validate the file header once rather than rediscovering unexpected keys on every row. Keep business invariants in the record constructor or another shared domain operation so they apply to direct calls as well as reflective calls.

**Key points**
- Prefer a typed call or factory when the target operation is already known.
- Declared generic metadata is not the same as the runtime type of an object’s contents.
- Reflection invokes validation you wrote; it does not supply a data contract.

## Putting It All Together

Wire the mapper at the same point you choose the import format. Pass the prepared mapper to the importer’s constructor. This is constructor injection: the importer receives a ready dependency rather than constructing or discovering it while reading a row. No framework is required.

```mermaid
flowchart LR
    A["Demo startup"] --> B["Prepare invoice plan"]
    B --> C["Create importer"]
    C --> D["Read valid row"]
    D --> E["Print invoice"]
    E --> F["Read negative amount"]
    F --> G["Print validation cause"]
```

1. At `Demo startup`, the program chooses `InvoiceRow.class` as the target for this import format.
2. `Prepare invoice plan` reads the declaration and validates the constructor before any row is submitted.
3. `Create importer` passes that plan to the importer’s constructor, so both calls use the same mapper.
4. `Read valid row` keeps `INV-42` as a string and parses `1250` as a `long`; `Print invoice` prints the returned identifier and amount.
5. `Read negative amount` parses `-5` successfully, but the `InvoiceRow` constructor rejects it.
6. `Print validation cause` prints the original message preserved by the mapper, showing that the failure came from validation rather than numeric conversion.

```java
package com.example.billing;

import java.util.Map;

public final class InvoiceImporter {
    private final RecordRowMapper<InvoiceRow> mapper;

    public InvoiceImporter(RecordRowMapper<InvoiceRow> mapper) {
        this.mapper = mapper;
    }

    public InvoiceRow read(Map<String, String> row) {
        return mapper.read(row);
    }
}
```

```java
package com.example.billing;

import java.util.Map;

public final class ImportDemo {
    private ImportDemo() {}

    public static void main(String[] args) {
        var mapper = RecordRowMapper.forType(InvoiceRow.class);
        var importer = new InvoiceImporter(mapper);

        InvoiceRow invoice = importer.read(
                Map.of("invoice_id", "INV-42", "amount_cents", "1250"));
        System.out.println(invoice.invoiceId() + " " + invoice.amountCents());

        try {
            importer.read(Map.of("invoice_id", "INV-43", "amount_cents", "-5"));
        } catch (IllegalArgumentException exception) {
            System.out.println(exception.getCause().getMessage());
        }
    }
}
```

```bash
java -cp out com.example.billing.ImportDemo
```

```text
INV-42 1250
amountCents must be nonnegative
```

The demo inspects the cause for a deliberately chosen input that reaches the constructor. A real file reader should not assume every row failure has a cause: a missing column value, for example, is rejected before invocation. Use the importer’s error boundary to add the file identifier and row number, and distinguish a row you can reject from a broken mapping that should stop the job.

If a partner changes `invoice_id` to `document_id`, that is a new input contract. Give it a record with the corresponding annotation and prepare its plan when you register the new format. If future partners need different parsing or validation, give them a typed adapter instead of forcing every variation into one reflective mapper. The useful design is the split: discover an approved type once, then run ordinary parsing and business validation for each row.

**Key points**
- Prepare and inject one plan per supported import format.
- Keep mapping failures, conversion failures, and constructor validation distinguishable.
- Use reflection where several types share a rule; use ordinary Java calls where the rule is already explicit.
