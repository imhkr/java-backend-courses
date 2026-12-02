# Null Safety with JSpecify

Checkout fails for the `ECO` shipping service. The database returns a row, but its display label is SQL `NULL`. The Java code calls `strip()` on the label, and the request ends with a `NullPointerException` instead of showing a shipping option.

The checkout team agrees on a rule: show `Standard` when the label is missing. A developer adds a null check at the failing call site. That fixes the incident, but another caller can still make the same mistake. The catalog method returns `String`, which tells a Java caller what kind of value it can return, not whether it can return `null`.

The team moves that information into the method signature. The catalog now says that a label may be absent, and the checkout service says that its result is always present. A checker in the build can reject a caller that skips the null check, even if its tests only use rows with labels.

The database still returns the same rows, and the checkout service still needs to choose `Standard` at runtime. What changes is when the team finds a caller that forgot to make that choice: during the build instead of during checkout.

**JSpecify is a standard set of Java annotations that describes which reference types may contain `null` so tools can check how code passes, returns, and uses those values.**

## Put Nullability in the Contract

A *nullness contract* tells a caller whether it can pass or receive `null` at a particular position in a type. A *static checker* examines source code and dependency types without running the application. Spring Framework 7 publishes JSpecify annotations on its Java APIs, so a checker can use the same vocabulary for Spring methods and your own.

JSpecify ships the annotations, not the checker. If your application uses the annotations directly, declare a direct dependency. This Maven dependency uses JSpecify 1.0.0:

```xml
<dependency>
    <groupId>org.jspecify</groupId>
    <artifactId>jspecify</artifactId>
    <version>1.0.0</version>
</dependency>
```

Start with a package you own. Put this declaration in `src/main/java/com/example/nullsafety/package-info.java`:

```java
@NullMarked
package com.example.nullsafety;

import org.jspecify.annotations.NullMarked;
```

`@NullMarked` makes ordinary, unannotated reference types in this scope non-null by default. `@Nullable` marks a type use where `null` is allowed. A *type use* is a position where a type appears: for example, a method’s return type or the element type inside `List<String>`. A package annotation covers that exact package, not its subpackages.

```java
package com.example.nullsafety;

import org.jspecify.annotations.Nullable;

public interface CarrierCatalog {
    @Nullable String findLabel(String serviceCode);
}
```

The two occurrences of `String` have different contracts. The caller supplies a non-null `serviceCode`. The catalog can return a `String` or `null`. The input default saves an annotation; the explicit annotation on the result calls attention to a decision the caller must make.

```mermaid
flowchart TD
    A["Marked package"] --> B["CarrierCatalog"]
    B --> C["Service code is non-null"]
    B --> D["Label may be null"]
    D --> E["Caller handles absence"]
```

1. **Marked package** sets the non-null default for ordinary reference types in `com.example.nullsafety`.
2. **CarrierCatalog** puts the contract on the interface callers use, not just on the database implementation.
3. **Service code is non-null** is the input rule: a caller cannot supply `null` to mean “any service.”
4. **Label may be null** is the result rule: `@Nullable` explicitly permits a missing label.
5. **Caller handles absence** means the caller must test, propagate, or translate the nullable result before treating it as a usable string.

Outside a marked scope, an unannotated type can have *unspecified nullness*: the signature does not tell you whether `null` is allowed. That is different from deliberately declaring a nullable result. A checker may accept calls to unannotated dependencies to keep migration practical, so a clean build does not establish that every dependency honors your assumptions.

### Nullness Inside a Generic Type

A *type argument* is the type you supply to a generic declaration, such as `String` in `List<String>`. The list reference and its elements have separate contracts. In this package, `List<@Nullable String>` is a list that must exist but can contain null elements. `@Nullable List<String>` may be absent, but if it exists, its elements must be non-null. An empty list is present in both cases.

If you write a generic class that should accept either kind of value, put the allowance on the *bound*, the constraint on its type argument:

```java
package com.example.nullsafety;

import org.jspecify.annotations.Nullable;

public final class LabelValue<Value extends @Nullable Object> {
    private final Value value;

    public LabelValue(Value value) {
        this.value = value;
    }

    public Value value() {
        return value;
    }
}
```

For `LabelValue<String>`, the constructor takes a non-null string and `value()` returns one. For `LabelValue<@Nullable String>`, both positions allow `null`. Plain `Value` preserves the nullness supplied by the caller; writing `@Nullable Value` on the return type would permit `null` even for `LabelValue<String>`. In a marked scope, a bare type parameter declaration does not provide the nullable upper bound shown here.

**Key points**
- Put nullness on the public contract the caller actually sees.
- `@NullMarked` sets a default; `@Nullable` identifies the type use that permits `null`.
- Unspecified nullness is missing information, not proof that a value is safe.
- A container and the values inside it have separate contracts.

## Fix the Call Site

The catalog reports whether it has a label. Checkout decides what to display when it does not. Keep that decision in the service so another caller can still tell whether a label was supplied. Save the following wrong example separately from the checked application sources; it is valid Java, but it violates the contract a nullness checker should enforce.

```java
package com.example.nullsafety;

public final class UnsafeQuoteService {
    private final CarrierCatalog catalog;

    public UnsafeQuoteService(CarrierCatalog catalog) {
        this.catalog = catalog;
    }

    public String labelFor(String serviceCode) {
        return catalog.findLabel(serviceCode).strip(); // Wrong: the result may be null.
    }
}
```

The corrected service reads the result into a local variable. A *dereference* is an operation that needs a non-null reference, such as calling `strip()` on a string. The service dereferences the label only on the path where it has established that the reference is non-null.

```java
package com.example.nullsafety;

import org.springframework.stereotype.Service;

@Service
public final class QuoteService {
    private final CarrierCatalog catalog;

    public QuoteService(CarrierCatalog catalog) {
        this.catalog = catalog;
    }

    public String labelFor(String serviceCode) {
        var label = catalog.findLabel(serviceCode);
        if (label == null) {
            return "Standard"; // Checkout owns the fallback.
        }
        return label.strip();
    }
}
```

```mermaid
flowchart TD
    A["QuoteService.labelFor"] --> B["CarrierCatalog.findLabel"]
    B --> C{"Is label null?"}
    C -->|Yes| D["Return Standard"]
    C -->|No| E["Strip and return label"]
```

1. **QuoteService.labelFor** receives the service code for the option checkout is rendering.
2. **CarrierCatalog.findLabel** supplies a label or `null`; it does not decide what checkout should show.
3. **Is label null?** tests the value from that one call, before the service tries to use it as a string.
4. **Return Standard** handles the **Yes** branch and supplies a non-null result without using the missing label.
5. **Strip and return label** handles the **No** branch. It removes surrounding whitespace from the string already tested.

### Translate Database Absence Once

The JDBC implementation has two ways to come back without a label. A code might have no row, or its row might have a SQL `NULL` in `display_label`. For this particular API, both mean “no label to display.” That is a design choice. If you later need to distinguish an unknown carrier service from a known service missing its label, return a result that preserves both states instead of asking callers to guess what `null` meant.

Use these fixtures in a development PostgreSQL database:

```sql
create table carrier_service (
    code text primary key,
    display_label text
);

insert into carrier_service (code, display_label) values
    ('EXP', '  Express  '),
    ('ECO', null);
```

In a Boot application with the JDBC starter, the PostgreSQL driver, a configured data source, and component scanning for this package, inject the configured `JdbcClient`:

```java
package com.example.nullsafety;

import org.jspecify.annotations.Nullable;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;

@Component
public final class JdbcCarrierCatalog implements CarrierCatalog {
    private final JdbcClient jdbcClient;

    public JdbcCarrierCatalog(JdbcClient jdbcClient) {
        this.jdbcClient = jdbcClient;
    }

    @Override
    public @Nullable String findLabel(String serviceCode) {
        var row = jdbcClient.sql("""
                select display_label
                from carrier_service
                where code = :code
                """)
                .param("code", serviceCode)
                .query((resultSet, rowNumber) ->
                        new CarrierRow(resultSet.getString("display_label")))
                .optional();

        if (row.isEmpty()) {
            return null;
        }
        return row.get().displayLabel();
    }

    private record CarrierRow(@Nullable String displayLabel) {
    }
}
```

`Optional<CarrierRow>` is a Java container that can hold one non-null row object or be empty. Here it represents whether a row exists. The `CarrierRow` itself can hold a nullable label. Returning an object from the mapper even when its label is null keeps the two states distinct until the last lines of `findLabel`, where the catalog deliberately translates them into its simpler return contract.

With these fixtures, `EXP` yields `Express`, `ECO` yields `Standard` because its label is null, and `NEW` yields `Standard` because there is no matching row. A connection failure does not yield `Standard`: the catalog does not catch a database exception and turn it into a missing value.

**Key points**
- Check a nullable value before dereferencing it, or carry the nullable contract forward.
- Keep the display fallback in checkout, not in the data lookup.
- No result row, a SQL `NULL`, and a failed query are different outcomes.

## Under the Hood

There are two paths to trace. The build decides whether the call is consistent with the declared contract. The running application fetches a value and executes the branch you wrote. Neither path substitutes for the other.

### At Build Time: From Type Use to Diagnostic

`javac` parses Java source and performs *type attribution*: it resolves names and determines the Java types of expressions. It resolves `catalog.findLabel(serviceCode)` to the method on `CarrierCatalog`, whether or not the actual bean will be a `JdbcCarrierCatalog`. JSpecify metadata gives a checker additional information about that resolved method. The checker does not instantiate Spring beans or ask PostgreSQL which rows exist.

```mermaid
flowchart TD
    A["Source and dependency classes"] --> B["javac type attribution"]
    B -->|Plain build| C["Class files without nullness checks"]
    B -->|Checked build| D["Nullness checker"]
    D -->|Violation| E["Build fails"]
    D -->|No violation| F["Class files with annotation metadata"]
```

1. **Source and dependency classes** provide Java declarations. Source supplies annotations directly; compiled dependencies can supply them as class-file metadata.
2. **javac type attribution** resolves method calls and expression types before the checker reasons about their nullness.
3. On the **Plain build** path, **Class files without nullness checks** means `javac` can emit bytecode for `UnsafeQuoteService`. It does not enforce the JSpecify contract. It can still preserve the annotations in the emitted files.
4. On the **Checked build** path, **Nullness checker** means a tool such as NullAway, loaded through Error Prone, examines the attributed code and applies its nullness rules.
5. On the **Violation** branch, **Build fails** when a detected violation is configured as an error. Calling `strip()` directly on the declared nullable result is the violation to look for here.
6. On the **No violation** branch, **Class files with annotation metadata** means the build succeeds and retains relevant annotations; it does not add runtime null guards.

The analysis of the corrected service is *flow-sensitive*: it can know different things about the same variable on different paths through a method. Immediately after the call, `label` may be null. At `if (label == null)`, there are two paths. The null path returns, so the only path reaching `label.strip()` is one where `label` is non-null. The checker tracks that fact about the local value, not a general claim about future calls to `findLabel`.

The compiler stores a return type annotation such as `@Nullable` on `CarrierCatalog.findLabel` in the class file as type-annotation metadata. That placement matters: annotations on a list reference and annotations on its element type have different locations. Tools reading the class file can distinguish them without access to the original source. The JVM does not turn either location into a rule that rejects `null`.

### At Startup and Runtime: From Constructor to Result

At startup, Spring creates the catalog and service as singleton beans: one instance of each in the application context for this example. It supplies `JdbcClient` to the catalog constructor and the catalog to the service constructor. There is no query at startup in these classes, and no per-request nullness state stored in either bean.

```mermaid
sequenceDiagram
    participant S as QuoteService
    participant C as JdbcCarrierCatalog
    participant J as JdbcClient
    participant D as PostgreSQL
    S->>C: Find label by code
    C->>J: Bind code and request optional row
    J->>D: Execute prepared select
    D-->>J: Return zero or one row
    opt Row exists
        J->>C: Invoke catalog row mapper
        C-->>J: Return CarrierRow
    end
    J-->>C: Return Optional of row
    C-->>S: Return label or null
    S->>S: Choose label or Standard
```

1. **QuoteService** calls **JdbcCarrierCatalog** through `CarrierCatalog.findLabel`. On this synchronous path, the calling thread continues into the catalog.
2. **JdbcCarrierCatalog** calls **JdbcClient** to describe the SQL, bind `code`, and supply a `RowMapper` as a lambda. Calling `optional()` requests the result; writing the lambda does not execute the query.
3. **JdbcClient** uses Spring’s JDBC operations. For the named `:code` parameter, `NamedParameterJdbcTemplate` translates the placeholder to a positional parameter for a JDBC `PreparedStatement`. The driver sends the query and bound value to **PostgreSQL**.
4. **PostgreSQL** returns zero or one row because `code` is the primary key. The driver exposes the rows through a JDBC `ResultSet`; a database error takes the exception path instead.
5. In **Row exists**, Spring calls the mapper supplied by **JdbcCarrierCatalog**. `ResultSet.getString("display_label")` returns Java `null` for SQL `NULL`. The mapper still returns a non-null **CarrierRow**. With no row, Spring does not call the mapper.
6. **JdbcClient** returns an **Optional** to **JdbcCarrierCatalog**. Spring collects the mapped rows for this operation and derives the optional result from that collection. With this query, it contains either no row or one row object.
7. **JdbcCarrierCatalog** returns the nullable label to **QuoteService**. This is where the implementation intentionally gives no row and a null column the same meaning.
8. **QuoteService** chooses the stripped label or `Standard` on the calling thread. The ordinary Java branch performs this work; the annotation does not run a check or schedule a task.

### See It Yourself

With the correct examples in a Maven project, inspect both the contract and the implementation. In the `javap -v` output for `CarrierCatalog`, look for `RuntimeVisibleTypeAnnotations` and `METHOD_RETURN` on `findLabel`. In the `javap -c` listing for `QuoteService`, look for the branch before the call to `String.strip()`.

```bash
mvn -DskipTests compile
javap -v -classpath target/classes com.example.nullsafety.CarrierCatalog
javap -c -classpath target/classes com.example.nullsafety.QuoteService
```

To observe the build-time failure, use a build already configured to load NullAway through Error Prone. These are Error Prone options, not standalone `javac` flags. They make findings errors, scope the check to marked code, and enable JSpecify analysis for generic types.

```text
-Xep:NullAway:ERROR
-XepOpt:NullAway:OnlyNullMarked=true
-XepOpt:NullAway:JSpecifyMode=true
```

Temporarily add `UnsafeQuoteService` to the marked package and rebuild. The unchecked build can compile it; the checked build should flag the dereference. For the runtime trace, put breakpoints in the catalog’s row mapper and at the service’s null check. With `ECO`, the mapper runs and returns a record with a null label. With `NEW`, the mapper never runs. The service reaches the same fallback in both cases.

**Key points**
- A checker validates how code uses the declared type; it does not inspect live data.
- The class file preserves annotation metadata, but the JVM does not enforce it.
- Startup wires the beans; the calling thread performs the lookup and executes the fallback.

## Draw the Boundary in Production

A *boundary* is a place where data enters code whose contract you control. A partner import, a database driver, and an old Java library are all boundaries. Marking your package does not change what those sources can send. Decide at the boundary whether absence is valid, and make the output contract reflect that decision.

```mermaid
flowchart TD
    A["Incoming value"] --> B{"Is absence valid here?"}
    B -->|Yes| C["Return nullable value"]
    C --> D["Caller chooses policy"]
    B -->|No| E["Validate at entry"]
    E -->|Valid| F["Return non-null value"]
    E -->|Invalid| G["Reject the input"]
```

1. **Incoming value** is data from outside the contract you control, such as a field read by the carrier import.
2. **Is absence valid here?** is a business decision. A checkout display label can have a fallback; the partner import may require a label before accepting a record.
3. On the **Yes** branch, **Return nullable value** declares absence explicitly rather than hiding it with an empty string.
4. **Caller chooses policy** means the consumer decides whether to substitute a label, omit it, or carry absence forward.
5. On the **No** branch, **Validate at entry** checks the actual value before the rest of the application trusts it.
6. On the **Valid** branch, **Return non-null value** makes the guarantee usable by callers without repeating the same validation at every call site.
7. On the **Invalid** branch, **Reject the input** stops the malformed record at the boundary, where you can still explain what was wrong.

### Migrate Legacy Code Without Pretending It Is Checked

`@NullUnmarked` removes the enclosing non-null default for a scope. Use it narrowly when a legacy class is not ready for the marked package. You can still state individual guarantees: `@NonNull` describes a type use that must not be null, even in an unmarked scope.

```java
package com.example.nullsafety;

import java.util.Map;
import org.jspecify.annotations.NonNull;
import org.jspecify.annotations.NullUnmarked;

@NullUnmarked
public final class LegacyCarrierImport {
    public String displayLabel(@NonNull Map<String, String> fields) {
        return fields.get("displayLabel");
    }
}
```

The map reference is explicitly non-null, but the return annotation is unspecified. `Map.get` can return `null` for an absent key even when all values stored in the map are non-null. Rather than trusting the old signature, put the new guarantee in an adapter: a class that translates one contract into another.

```java
package com.example.nullsafety;

import java.util.Map;

public final class PartnerLabelDecoder {
    private final LegacyCarrierImport legacyImport;

    public PartnerLabelDecoder(LegacyCarrierImport legacyImport) {
        this.legacyImport = legacyImport;
    }

    public String requireLabel(Map<String, String> fields) {
        var label = legacyImport.displayLabel(fields);
        if (label == null || label.isBlank()) {
            throw new IllegalArgumentException("Partner displayLabel must be nonblank");
        }
        return label;
    }
}
```

This adapter enforces two distinct rules. The value must exist, and it must contain more than whitespace. Only the first is a nullness rule. Keep `@NullUnmarked` out of new code unless you need a deliberate migration exception. Adding it to a scope can make previously defaulted public parameter and return types unspecified; explicit type-use annotations still apply.

### Clean Up Elements Before Promising a Clean List

A check on a list reference cannot prove that the list has no null elements. The wrong implementation below can compile with plain `javac`, but `List.copyOf` rejects null elements at runtime. It does not filter them.

```java
package com.example.nullsafety;

import java.util.List;
import org.jspecify.annotations.Nullable;

public final class UnsafeLabelLists {
    public List<String> presentLabels(List<@Nullable String> labels) {
        return List.copyOf(labels); // Wrong: the input may contain null elements.
    }
}
```

If the policy is to drop missing labels, express it before returning the non-null element type. When the list itself is nullable but its elements are not, handle the list reference instead.

```java
package com.example.nullsafety;

import java.util.ArrayList;
import java.util.List;
import org.jspecify.annotations.Nullable;

public final class LabelLists {
    public List<String> presentLabels(List<@Nullable String> labels) {
        var present = new ArrayList<String>();
        for (var label : labels) {
            if (label != null) {
                present.add(label); // Only add values that passed the check.
            }
        }
        return List.copyOf(present);
    }

    public List<String> emptyIfMissing(@Nullable List<String> labels) {
        return labels == null ? List.of() : labels;
    }
}
```

Filtering and copying take work proportional to the number of elements processed and allocate storage for the retained labels. If a large export can produce clean records at the source, normalize there rather than copying the same batch in several downstream services. Do not filter when positions carry meaning: dropping the second element of a carrier-aligned list would shift every later label onto the wrong carrier.

The checkout fallback also needs an operational decision. If an import starts omitting labels, requests may still succeed while customers see `Standard` for every service. Count missing rows and null columns separately at the catalog boundary if operations needs to tell them apart. Use a fixed reason label such as `row_absent` or `column_null`, not a metric label for every service code. Do not add a second SQL lookup just to distinguish states you already had in the first result.

**Key points**
- Validate values at the boundary where both the source and the business rule are known.
- Use `@NullUnmarked` to contain migration work, not to silence inconvenient findings.
- Check container nullness and element nullness separately.
- Track fallback reasons where they are known; do not disguise infrastructure failures as absence.

## What JSpecify Is NOT

```mermaid
flowchart TD
    A["Question about a value"] --> B["Can null be passed or returned?"]
    A --> C["Must this input be rejected?"]
    A --> D["Can another thread change it?"]
    B --> E["Nullness contract and checker"]
    C --> F["Runtime validation"]
    D --> G["Concurrency design"]
```

1. **Question about a value** is the starting point. Identify what guarantee you want before choosing a mechanism.
2. **Can null be passed or returned?** asks about the API’s declared type. A **Nullness contract and checker** describe and check that rule in code the tool can analyze.
3. **Must this input be rejected?** asks about an actual value during execution. **Runtime validation** checks that value and rejects it according to policy.
4. **Can another thread change it?** asks about shared state. **Concurrency design** determines what a thread reads and whether multiple operations must happen together.

### Not Runtime Validation

A non-null return type does not reject a malformed partner record. The `if` statement in `PartnerLabelDecoder` does. Likewise, a `NOT NULL` constraint in PostgreSQL would protect stored data, while the JSpecify declaration protects the Java caller’s understanding of the method. They operate at different points. Add runtime checks where data is untrusted or where a violated invariant needs a clear failure; do not expect an annotation to perform those checks.

### Not a Domain Model for Absence

`@Nullable String` answers whether a reference might be null, not why. `Optional<String>` makes presence explicit through a container, but an empty optional still does not say whether a row was absent or its label was missing. Use the simplest type that expresses the distinction the caller needs. The catalog’s `Optional<CarrierRow>` and its nullable `displayLabel` express two separate distinctions without inventing extra states.

### Not a Concurrency Guarantee

A *shared field* can be accessed by more than one thread. A `volatile` field provides visibility for reads and writes, but it does not make two reads one operation. In this example another thread can remove an override after the first read and before the second. These two methods are a comparison; keep the unsafe one out of checked production sources.

```java
package com.example.nullsafety;

import org.jspecify.annotations.Nullable;

public final class DisplayLabelOverride {
    private volatile @Nullable String override;

    public void replace(@Nullable String label) {
        this.override = label;
    }

    public String withTwoReads(String fallback) {
        if (override == null) {
            return fallback;
        }
        return override.strip(); // Wrong: a second read can see null.
    }

    public String withOneRead(String fallback) {
        var snapshot = override; // Check and use the same reference.
        return snapshot == null ? fallback : snapshot.strip();
    }
}
```

The local `snapshot` makes this decision about one observed value. It does not guarantee the override is still current when the caller uses the result. If a business rule requires consistency across several fields or operations, design for that explicitly; a nullness annotation cannot define which updates belong together.

**Key points**
- JSpecify describes nullness; executable checks and database constraints enforce runtime rules.
- Use a richer result type when callers need to know why a value is absent.
- Check and use the same snapshot when another thread can replace the reference.

## Putting It All Together

The finished design puts a different guarantee at each layer. The catalog can return a nullable label. Checkout promises to return a display string. The partner import adapter rejects a missing required label instead of applying checkout’s fallback. These are not three versions of the same rule; they are three decisions made by the code that owns them.

```mermaid
flowchart TD
    A["Marked API contract"] --> B["Checked build"]
    B --> C["Branch tests"]
    C --> D["PostgreSQL boundary test"]
    D --> E["Observe fallback reasons"]
```

1. **Marked API contract** describes which inputs and outputs permit `null` before anyone reads the implementation.
2. **Checked build** catches a caller that forgets to handle the nullable result, even when no test happens to exercise that call with `null`.
3. **Branch tests** verify the business behavior the checker cannot know: `Standard` for a missing label, `Express` for a padded label, and rejection when a partner label is required.
4. **PostgreSQL boundary test** uses the real JDBC path to verify both the absent row and the null column. A fake catalog alone cannot tell you whether those two database cases map as intended.
5. **Observe fallback reasons** checks what happens after deployment. Successful responses do not prove that the source data still contains the labels you expected.

These unit tests run the decisions directly. A *unit test* here creates the service with a small stand-in for the catalog, so a database or a Spring application context is not needed to test the branch.

```java
package com.example.nullsafety;

import java.util.Map;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class QuoteServiceTest {
    @Test
    void usesStandardWhenTheCatalogHasNoLabel() {
        var quotes = new QuoteService(serviceCode -> null);

        assertEquals("Standard", quotes.labelFor("ECO"));
    }

    @Test
    void stripsWhitespaceFromAPresentLabel() {
        var quotes = new QuoteService(serviceCode -> "  Express  ");

        assertEquals("Express", quotes.labelFor("EXP"));
    }

    @Test
    void rejectsAMissingRequiredPartnerLabel() {
        var decoder = new PartnerLabelDecoder(new LegacyCarrierImport());

        assertThrows(IllegalArgumentException.class,
                () -> decoder.requireLabel(Map.of()));
    }
}
```

Use the SQL fixtures to test the catalog separately: `findLabel("EXP")` returns the padded value, `findLabel("ECO")` returns `null` from an existing row, and `findLabel("NEW")` returns `null` without a row. Testing the catalog and the service separately catches a regression where someone moves formatting or fallback logic into the lookup and callers lose the original information.

Start rollout with one marked package and make violations fail the build there. Expand when the neighboring API contracts are understood. A useful rollout leaves you with fewer unknown boundaries, not just more annotations. When a developer adds a checkout caller next month, the signature should tell them what can be absent, the checker should catch an unsafe use, and the tests should show what the application does when absence is real.

**Key points**
- Use the build to check how code uses nulls and tests to check what the application does about them.
- Exercise both a missing row and a SQL `NULL` through the real JDBC path.
- Expand marked scopes as you settle their boundary contracts, not simply by directory count.
