# Builder

On Monday, the billing team adds an option to its invoice export: include voided invoices. The nightly job already passes `true, false` to a constructor. In review, nobody can tell which flag means “include headers” and which means “include voided.” Both are booleans, so swapping them still compiles.

The same constructor takes a date range and a list of columns. One caller passes the dates in reverse order. Another hands over a list it intends to keep editing. The export should reject the dates before queuing the job, and editing the caller’s list should not change what the worker exports.

By Friday, the nightly job starts with an account ID and adds options by name. An operator’s export uses the same construction rules but sets a date range and chooses a different set of columns. Both paths call `build()` before putting anything on the queue.

The worker now receives an immutable request: an object whose observable contents do not change after construction. The caller gets readable choices, and the worker gets a request that was checked before it arrived.

**A builder is a separate, usually mutable object that collects the inputs for a product and creates that product in a final step.**

## When Construction Needs Its Own API

A constructor works well when a few required values tell the whole story. An invoice export is different: the account is required, the date range can be omitted, and most callers accept the default columns and flags. A single constructor makes callers spell out every default. Several overloaded constructors make the team maintain multiple ways of expressing combinations of those defaults.

Here is the positional version. It validates the account and date order and takes ownership of the column data, so the problem is not that a constructor *cannot* protect an object. The problem is that this constructor makes its callers do too much work to express ordinary choices.

```java
package com.example.export;

import java.time.LocalDate;
import java.util.List;
import java.util.Objects;

public record PositionalExportRequest(
        String accountId,
        LocalDate from,
        LocalDate to,
        boolean includeHeader,
        boolean includeVoided,
        List<String> columns) {

    public PositionalExportRequest {
        if (Objects.requireNonNull(accountId, "accountId").isBlank()) {
            throw new IllegalArgumentException("accountId must not be blank");
        }
        if ((from == null) != (to == null)
                || (from != null && from.isAfter(to))) {
            throw new IllegalArgumentException("Invalid date range");
        }
        columns = List.copyOf(columns);
        if (columns.isEmpty()) {
            throw new IllegalArgumentException("At least one column is required");
        }
    }

    public static PositionalExportRequest nightly() {
        return new PositionalExportRequest(
                "acct-42", null, null, true, false, // Which flag controls voided invoices?
                List.of("invoice_id", "total"));
    }
}
```

The builder gives each optional choice a name. It also lets the product own the defaults: the nightly caller no longer has to know which column list to pass just to get the standard export. These defaults are behavior, not formatting. Changing the default for `includeVoided` changes the flag for every caller that leaves it unset and can change which invoices are exported.

```mermaid
flowchart LR
    P["Positional call"] --> C["Constructor"]
    N["Named choices"] --> B["Builder"]
    B --> R["ExportRequest"]
```

1. The **Positional call** supplies every argument to the **Constructor**. A reviewer must match the arguments to the declaration to interpret `true, false`.
2. **Named choices** go to the **Builder** through methods such as `includeVoided(true)`. Omitted choices retain their defaults.
3. The **Builder** creates an **ExportRequest** only when the caller invokes `build()`. Until then, the caller is configuring a request, not holding one.

Make a design decision before writing the methods: what is required, what has a default, and which values must agree? Here, an account ID is required. Omitting the date range means no date filter. Providing a range means both endpoints are present and the start is no later than the end. An export must contain at least one supported column, and column order matters because it becomes the output order.

The benefit comes with a cost. A builder adds a type, duplicates some state while construction is in progress, and gives you another API to maintain. If the problem is only two easy-to-swap arguments, a small value type such as a date range may solve it without a builder. Choose a builder when several optional choices matter at the call site, not simply because a class has fields.

**Key points**
- Use named builder methods when optional choices are hard to read in a positional call.
- Put defaults in one place, and treat changes to them as behavior changes.
- Prefer a constructor or a small value type when it already makes the call clear.

## Implement the Builder

Keep the builder nested inside the product when it serves only that product. A nested `static` class does not need an enclosing `ExportRequest` instance. That is what you want: there is no request yet. The product’s constructor is private, so ordinary callers can create a request only through `build()`.

The entry point requires the account ID. That prevents callers from forgetting to supply it, but it does not prove the string is meaningful; the builder constructor still checks for null and blank values. `dateRange(from, to)` takes the endpoints together, while the product constructor checks their relationship. When the builder is confined to one thread, every returned request has either both endpoints or neither.

```java
package com.example.export;

import java.time.LocalDate;
import java.util.List;
import java.util.Objects;
import java.util.Set;

public final class ExportRequest {
    private static final Set<String> ALLOWED_COLUMNS =
            Set.of("invoice_id", "issued_on", "total");

    private final String accountId;
    private final LocalDate from;
    private final LocalDate to;
    private final boolean includeHeader;
    private final boolean includeVoided;
    private final List<String> columns;

    private ExportRequest(Builder builder) {
        if (builder.from != null && builder.from.isAfter(builder.to)) {
            throw new IllegalArgumentException("from must not be after to");
        }
        if (builder.columns.isEmpty()) {
            throw new IllegalArgumentException("At least one column is required");
        }
        for (String column : builder.columns) {
            if (!ALLOWED_COLUMNS.contains(column)) {
                throw new IllegalArgumentException("Unsupported column: " + column);
            }
        }

        this.accountId = builder.accountId;
        this.from = builder.from;
        this.to = builder.to;
        this.includeHeader = builder.includeHeader;
        this.includeVoided = builder.includeVoided;
        this.columns = builder.columns;
    }

    public static Builder builder(String accountId) {
        return new Builder(accountId);
    }

    public String accountId() {
        return accountId;
    }

    public LocalDate from() {
        return from;
    }

    public LocalDate to() {
        return to;
    }

    public boolean includeHeader() {
        return includeHeader;
    }

    public boolean includeVoided() {
        return includeVoided;
    }

    public List<String> columns() {
        return columns;
    }

    public static final class Builder {
        private final String accountId;
        private LocalDate from;
        private LocalDate to;
        private boolean includeHeader = true;
        private boolean includeVoided = false;
        private List<String> columns = List.of("invoice_id", "total");

        private Builder(String accountId) {
            this.accountId = Objects.requireNonNull(accountId, "accountId");
            if (accountId.isBlank()) {
                throw new IllegalArgumentException("accountId must not be blank");
            }
        }

        public Builder dateRange(LocalDate from, LocalDate to) {
            LocalDate checkedFrom = Objects.requireNonNull(from, "from");
            LocalDate checkedTo = Objects.requireNonNull(to, "to");
            this.from = checkedFrom;
            this.to = checkedTo;
            return this;
        }

        public Builder includeHeader(boolean includeHeader) {
            this.includeHeader = includeHeader;
            return this;
        }

        public Builder includeVoided(boolean includeVoided) {
            this.includeVoided = includeVoided;
            return this;
        }

        public Builder columns(List<String> columns) {
            this.columns = List.copyOf(columns); // Capture the selection now.
            return this;
        }

        public ExportRequest build() {
            return new ExportRequest(this);
        }
    }
}
```

Validation happens at two points. Some errors are rejected immediately at the option call: `columns(null)` fails when called. Other checks, including whether the column list is nonempty and all names are supported, are deferred to `build()`. The product constructor checks the completed state: a reversed range fails at `build()`. Notice that `dateRange()` checks both inputs before changing either field. If a caller passes a null end date and catches the exception, the builder still holds its previous range.

`List.copyOf()` takes a snapshot of the column references and returns an unmodifiable list. The elements are strings, which are immutable, so that protects the contents as well as the list structure. The private constructor can keep the builder’s list reference because every possible value comes from `List.of()` or `List.copyOf()`. Calling `columns()` again replaces the builder’s reference; it does not edit the old list.

```mermaid
flowchart TD
    A["Account ID"] --> B["Builder defaults"]
    B --> O["Optional choices"]
    B --> V["Build validation"]
    O --> V
    V -->|Valid| R["ExportRequest"]
    V -->|Invalid| E["Exception"]
```

1. The **Account ID** is checked at entry. If it passes, the caller receives a builder with **Builder defaults** for the flags, columns, and absent date range.
2. **Builder defaults** can go directly to **Build validation** when the caller wants a standard request.
3. **Optional choices** replace selected defaults or set a date range. The resulting state goes to **Build validation** when the caller invokes `build()`.
4. If **Build validation** succeeds, the caller receives an **ExportRequest**. If it fails, the **Exception** reaches the caller and no request is returned.

The defaults path deserves a test just as much as the all-options path. A default can drift during a refactor without breaking compilation. Test the result callers rely on, such as the standard column order and exclusion of voided invoices, rather than asserting which initializer produced it.

**Key points**
- Require essential input at the entry point and give optional choices named methods.
- Reject local input errors early and check relationships before returning a product.
- Capture mutable inputs at a documented point, and expose only state callers cannot change.

## Under the Hood

Consider a request for account `acct-42` that calls `columns(selected)` and then `build()`. This is plain Java. There is no annotation processor producing a builder, and no Spring container assembling the request. The Java compiler sees a static method call followed by ordinary instance calls. The fluent syntax means that each option method returns a receiver for the next call; here that receiver is always the same builder.

```mermaid
sequenceDiagram
    participant C as Caller
    participant R as ExportRequest
    participant B as Builder
    participant L as List
    C->>R: builder(accountId)
    R->>B: invoke constructor on new builder
    B-->>R: constructor completes
    R-->>C: builder reference
    C->>B: columns(selected)
    B->>L: static List.copyOf(selected)
    L-->>B: unmodifiable list
    B-->>C: same builder
    C->>B: build()
    B->>R: invoke constructor on new request, passing builder
    alt Validation succeeds
        R-->>B: constructor completes
        B-->>C: request reference
    else Validation fails
        R-->>B: constructor throws
        B-->>C: build propagates exception
    end
```

1. **Caller** invokes the static entry point on **ExportRequest** with the account ID. This step asks for a builder, not a product.
2. `new Builder(accountId)` allocates a **Builder**. Its date fields start as `null`, and its instance field initializers set the flag and column defaults before the constructor body checks the account ID. The `new` expression yields the builder reference, which `builder()` returns to **Caller**.
3. **Caller** passes its selection to **Builder**. **Builder** calls the static `List.copyOf()` method, keeps the unmodifiable result, and returns the same builder reference.
4. **Caller** invokes `build()` on **Builder**. `new ExportRequest(this)` allocates a request and invokes its private constructor, passing the builder.
5. The constructor checks the date order and columns, then assigns the final fields. If it completes normally, the `new` expression yields the request reference and `build()` returns it. If the constructor throws, `build()` propagates the exception and returns no request.

There are three distinct points to distinguish. At compile time, `javac` checks the argument types and that the method following `columns()` exists on `ExportRequest.Builder`. At runtime, class initialization establishes the static allowed-column set when `ExportRequest` is first actively used, unless the class was already initialized. That does not have to happen at application startup. Each call to `builder()` then creates fresh instance state, and each successful `build()` creates a product.

At the bytecode level, the call to `ExportRequest.builder()` and the call to `List.copyOf()` use `invokestatic`. Calls to `columns()` and `build()` use `invokevirtual`. The construction paths use `new` to create an instance and `invokespecial` to invoke its constructor. Returning `this` does not allocate a new builder for each option. It returns a reference that the next call uses as its receiver.

At the data level, the builder holds references to the account ID, the dates, and the column list, plus two boolean fields. Building the request does not clone the dates or strings. Those values are immutable, so the request can safely hold the same references. `List.copyOf()` need not allocate a fresh list when its input is already suitable. The guarantee to rely on is that later changes to the caller’s list cannot change the captured selection, not that the two list references always differ.

All those calls run on the thread that invoked the chain. The builder does not itself schedule work, acquire locks explicitly, or create a worker. Methods it invokes can still synchronize, as when copying a synchronized input list. If a web handler creates a request and hands it to an export worker, that handoff is a separate step. A `BlockingQueue<ExportRequest>`, for example, provides a thread-safe transfer from a producer to a consumer. Put the completed request on the queue, not the mutable builder.

### See It Yourself

Save the lesson’s `ExportRequest` class as `src/com/example/export/ExportRequest.java` and this caller as `src/com/example/export/BuilderCallSite.java`:

```java
package com.example.export;

import java.time.LocalDate;
import java.util.List;

public final class BuilderCallSite {
    public static void main(String[] args) {
        String accountId = "acct-42";
        List<String> selected = List.of("invoice_id");

        if (args.length > 0) {
            ExportRequest.builder(accountId)
                    .dateRange(LocalDate.of(2026, 11, 30), LocalDate.of(2026, 11, 1))
                    .build();
            return;
        }

        ExportRequest.builder(accountId).columns(selected).build();
    }
}
```

Run these commands with a JDK 25 toolchain. Quoting the nested class name keeps the shell from interpreting the dollar sign.

```bash
javac -d out src/com/example/export/ExportRequest.java src/com/example/export/BuilderCallSite.java
javap -classpath out -c -p com.example.export.BuilderCallSite
javap -classpath out -c -p com.example.export.ExportRequest
javap -classpath out -c -p 'com.example.export.ExportRequest$Builder'
```

In `BuilderCallSite.main()`, look for `invokestatic` at the call to `ExportRequest.builder()` and `invokevirtual` at the calls to `columns()` and `build()`. Pass `reversed` as a program argument to exercise the reversed-range failure path.

In the disassembly for `columns()`, find the call to `List.copyOf`, the field assignment, and the return of the receiver. In `build()`, find the allocation and private constructor call. To see the source-level failure path, put a breakpoint on the first line of the private `ExportRequest` constructor and pass a reversed range. The caller receives an exception from `build()` and does not reach its next statement unless it handles that exception.

**Key points**
- Fluent calls here mutate one builder and return the same reference.
- Class initialization establishes shared constants; each builder and product has its own instance state.
- `build()` runs on the caller’s thread and either returns a complete request or throws.

## Where Builders Fail in Production

The first failure is pretending that a `final` field makes its contents immutable. `final` prevents the reference from being reassigned. It does not stop the owner of an `ArrayList` from clearing it. `Collections.unmodifiableList()` blocks writes through the returned view, but the view still reads from the original list.

```java
package com.example.export;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

public record AliasedColumns(List<String> columns) {
    public AliasedColumns {
        columns = Collections.unmodifiableList(columns); // A view, not a snapshot.
    }

    public static void main(String[] args) {
        List<String> selected = new ArrayList<>(List.of("invoice_id"));
        AliasedColumns request = new AliasedColumns(selected);
        selected.clear();
        System.out.println(request.columns()); // []
    }
}
```

The right version captures the selection when the caller passes it to the builder. That timing matters: the caller can clear its list before `build()` and the original selection still survives. The tradeoff is that edits the caller makes afterward are not picked up automatically. To change the selection, call `columns()` again.

```java
package com.example.export;

import java.util.ArrayList;
import java.util.List;

public final class ColumnSnapshotExample {
    public static void main(String[] args) {
        List<String> selected = new ArrayList<>(List.of("invoice_id"));
        ExportRequest.Builder builder =
                ExportRequest.builder("acct-42").columns(selected); // Capture now.

        selected.clear();
        ExportRequest request = builder.build();
        System.out.println(request.columns()); // [invoice_id]
    }
}
```

The second failure is treating a mutable builder as reusable application state. A Spring service is normally a singleton within its container: multiple requests can call the same service instance. Storing a builder in a field means those requests can mutate the same options. Even on one thread, a flag set for one export sticks around for the next if that next call does not overwrite it.

```java
package com.example.export;

import java.util.List;

public final class SharedExportDraft {
    private final ExportRequest.Builder draft =
            ExportRequest.builder("acct-42"); // Shared mutable state.

    public ExportRequest forOperator(List<String> columns) {
        return draft.columns(columns).includeVoided(true).build();
    }

    public ExportRequest nightly() {
        return draft.build(); // Keeps the previous caller's choices.
    }
}
```

```mermaid
flowchart TD
    O["Operator call"] -->|Sets options| S["Shared builder"]
    N["Nightly call"] -->|Builds next| S
    S --> W["Nightly request with operator options"]
    F["Fresh nightly builder"] --> D["Nightly request with defaults"]
```

1. The **Operator call** sets columns and enables voided invoices on the **Shared builder**.
2. The **Nightly call** builds next from the **Shared builder**, without replacing either option.
3. The result is a **Nightly request with operator options**, even though nothing ran concurrently. With overlapping calls, separate field writes can also interleave.
4. A **Fresh nightly builder** instead produces a **Nightly request with defaults**. It has no mutable state in common with the operator’s builder.

Create a fresh builder for each request, as the final example does. Do not add locks to rescue the shared design. Synchronizing each method separately does not make the whole chain atomic, and synchronizing the whole chain still leaves stale values unless every caller resets them. A local builder avoids both problems.

The third failure is putting expensive or unreliable operations in `build()`. Checking the date order and scanning the selected columns are local operations. Looking up account permissions in a database or discovering columns from a remote service is not. If a database call is buried inside `build()`, it can occupy a request thread and wait for a connection precisely when traffic is high. The caller also loses a clear place to distinguish invalid input from a temporarily unavailable dependency.

Keep authorization and external lookups in the application service that owns the export operation. The builder can establish that `acct-42` is nonblank; it cannot establish that the caller may export that account. Validate input size at the boundary as well. Copying and checking a list costs work proportional to its length when a copy is needed. A short allowlist does not bound input length: a client could send the same allowed column thousands of times unless the boundary limits it.

**Key points**
- An unmodifiable view is not a snapshot; copy mutable inputs when ownership changes.
- Keep builders local to one construction operation, especially in shared services.
- Keep `build()` free of external I/O, and bound untrusted input before copying it.

## What Builder Is NOT

```mermaid
flowchart TD
    Q["Construction question"] -->|Few clear inputs| C["Constructor"]
    Q -->|One named recipe| F["Factory method"]
    Q -->|Several optional choices| B["Builder"]
    B -->|Final construction| V["Validated product"]
```

1. Start with the **Construction question**: what makes this object hard for a caller to create correctly?
2. Choose a **Constructor** when there are few inputs and their meaning is obvious.
3. Choose a **Factory method** when callers need a named recipe rather than control over each construction step.
4. Choose a **Builder** when callers independently select several options.
5. The **Builder** performs **Final construction** at `build()`, yielding a **Validated product** when the choices satisfy its rules.

### Not a Requirement for Every Immutable Class

A Java record with two clear components can be easier to use than a builder for those same components. A builder does not create immutability; ownership of data and the product’s API do. The positional export example already protects its list. Its reason for switching to a builder is readability and control of defaults, not an inability to make a record immutable.

### Not a Factory Recipe

A named factory method is a method that returns a finished object. If every nightly export uses the same options, a method such as `nightly(accountId)` is enough for that caller. The method may use the builder internally without exposing any construction steps. Conversely, `ExportRequest.builder(accountId)` returns a draft, not a finished export request. The useful distinction is what the caller still has to decide after the method returns.

### Not Compile-Time Proof of Valid Input

This design makes the account argument mandatory in source code, but `builder(" ")` still compiles. So does `dateRange(later, earlier)`: the Java type of each argument is correct, but the relation between the values is not. A staged builder uses different interfaces for different phases so the caller cannot invoke `build()` before completing required steps. That is useful for a genuinely complex sequence, but it adds types and still cannot prove that one date precedes another. Here a required entry argument and runtime validation are enough.

**Key points**
- Immutability comes from the product’s state and API, not the construction pattern.
- Name a fixed recipe with a factory method; expose a builder for independent choices.
- Use types to prevent missing steps where practical, and validate relationships at runtime.

## Putting It All Together

The nightly job and the operator export now share one product without sharing mutable construction state. The nightly job says nothing about flags or columns because defaults are its intent. The operator method names every deviation: it sets a reporting window, requests voided invoices, and selects two columns in the required order.

```java
package com.example.export;

import java.time.LocalDate;
import java.util.List;

public final class ExportRequests {
    public ExportRequest nightly(String accountId) {
        return ExportRequest.builder(accountId).build(); // Fresh defaults per job.
    }

    public ExportRequest forOperator(
            String accountId, LocalDate from, LocalDate to) {
        return ExportRequest.builder(accountId)
                .dateRange(from, to)
                .includeVoided(true)
                .columns(List.of("invoice_id", "issued_on"))
                .build();
    }

    public static void main(String[] args) {
        ExportRequests requests = new ExportRequests();
        ExportRequest operator = requests.forOperator(
                "acct-42", LocalDate.of(2026, 11, 1), LocalDate.of(2026, 11, 30));
        ExportRequest nightly = requests.nightly("acct-42");

        System.out.println(operator.columns());       // [invoice_id, issued_on]
        System.out.println(operator.includeVoided()); // true
        System.out.println(nightly.columns());        // [invoice_id, total]
        System.out.println(nightly.includeVoided());   // false
    }
}
```

```mermaid
flowchart LR
    N["Nightly job"] --> NB["Nightly builder"]
    O["Operator handler"] --> OB["Operator builder"]
    NB --> NR["Nightly request"]
    OB --> OR["Operator request"]
    NR --> Q["Export queue"]
    OR --> Q
    Q --> W["Export worker"]
```

1. The **Nightly job** creates a **Nightly builder** with the account ID and uses its defaults.
2. The **Operator handler** creates a separate **Operator builder** and sets the date range, columns, and voided-invoice flag.
3. The **Nightly builder** validates and creates a **Nightly request**. The **Operator builder** independently validates and creates an **Operator request**. An invalid build stops its own path before a request exists to queue.
4. The **Nightly request** and **Operator request** can both enter the **Export queue**. Only completed products cross that boundary.
5. The **Export worker** takes a request from the **Export queue** and uses its fixed options. It does not set missing defaults or repair invalid combinations.

Test what the production paths promise. Run the operator path before the nightly path to catch stale options. Supply a reversed range and check that construction fails before the submission step. Change a mutable input list after passing it to `columns()` and verify that the product still contains the original selection. These checks cover three different contracts: independence between calls, validation before handoff, and ownership of data.

The payoff is at both ends of the construction boundary. The caller can say what is special about this export without repeating the standard options. The worker can trust the request’s structure without knowing how it was assembled. If the number of options shrinks and a constructor becomes just as clear, remove the builder. Its job is to make correct construction easier, not to remain part of the design forever.

**Key points**
- Start with a fresh builder for each request and name only the choices that differ from defaults.
- Queue a completed export request so the worker does not have to resolve defaults or validate a draft.
- Test defaults, rejected combinations, and isolation from later changes.
