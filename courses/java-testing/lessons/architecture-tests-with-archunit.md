# Architecture Tests with ArchUnit

On Monday, the billing team replaces an in-memory invoice store with a database adapter. Issuing an invoice still passes its tests. Then a developer tries to reuse that operation in a reminder job and discovers that its constructor asks for the old storage class by name. The tests proved that an invoice could be issued. They never asked whether issuing one should know where it was stored.

The team changes the constructor to accept `InvoiceStore`, an interface owned by the invoice operation. The storage class implements that interface. A separate wiring class decides which implementation to use. Now the reminder job can reuse the operation without changing it or importing a storage class.

Two weeks later, a pull request adds a second invoice operation and takes the old shortcut. The code compiles. Its behavior tests pass. This time, a test points to the field whose type crosses the boundary and explains why that reference is forbidden.

The useful question is not “Does this code look layered?” It is “Which classes are allowed to name which other classes, and can the build catch a violation before another caller relies on it?”

**An architecture test uses rules over compiled class information to check whether code respects structural boundaries, such as which packages may depend on one another.**

## The Boundary You Want to Protect

A *dependency* here is a reference from one compiled class to another type. A field type, a constructor parameter, and a method call can all create one. This is not the same as the object that receives a call while the program runs. `IssueInvoice` can call a database-backed object at runtime without naming that object's class in its own code.

Put the decision to issue an invoice in an `application` package. Give that package a *port*: an interface that describes an operation the application needs. Put the implementation in an `adapter` package. An *adapter* is code that connects the port to a particular mechanism, such as a database or, in this example, an in-memory set.

```mermaid
flowchart LR
    Bad["DirectIssueInvoice"] -->|names| Store["InMemoryInvoiceStore"]
    Good["IssueInvoice"] -->|names| Port["InvoiceStore"]
    Store -->|implements| Port
```
1. `DirectIssueInvoice` names `InMemoryInvoiceStore`, so the application class depends directly on a storage choice.
2. `IssueInvoice` names `InvoiceStore`, so the application class depends on an interface it owns.
3. `InMemoryInvoiceStore` implements `InvoiceStore`, so the storage code depends on the application contract rather than the other way around.

Place `InvoiceStore.java` in the production source tree. The port says what the application needs to do without prescribing how the store carries it out.

```java
package com.example.billing.invoice.application;

@FunctionalInterface
public interface InvoiceStore {
    void save(String invoiceNumber);
}
```

Place `InMemoryInvoiceStore.java` in the production adapter package. This implementation is deliberately small: the test will care about its type and package, not its storage behavior.

```java
package com.example.billing.invoice.adapter.persistence;

import com.example.billing.invoice.application.InvoiceStore;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

public final class InMemoryInvoiceStore implements InvoiceStore {
    private final Set<String> invoiceNumbers = ConcurrentHashMap.newKeySet();

    @Override
    public void save(String invoiceNumber) {
        invoiceNumbers.add(invoiceNumber);
    }
}
```

Here is the shortcut. Save `DirectIssueInvoice.java` under `src/test/java`, in the package shown. It is a *test fixture*: a deliberately constructed example that lets a test check whether the rule rejects the wrong design. It compiles, and its `issue` method can save an invoice number. Constructor injection does not fix the dependency direction when the constructor still requires a concrete adapter.

```java
package com.example.billing.invoice.application;

import com.example.billing.invoice.adapter.persistence.InMemoryInvoiceStore;

public final class DirectIssueInvoice {
    private final InMemoryInvoiceStore store; // Application code names the adapter.

    public DirectIssueInvoice(InMemoryInvoiceStore store) {
        this.store = store;
    }

    public void issue(String invoiceNumber) {
        store.save(invoiceNumber);
    }
}
```

Place `IssueInvoice.java` in the production application package. The method still saves the number, but the constructor no longer decides which storage implementation can do it.

```java
package com.example.billing.invoice.application;

public final class IssueInvoice {
    private final InvoiceStore store; // Application code names only its port.

    public IssueInvoice(InvoiceStore store) {
        this.store = store;
    }

    public void issue(String invoiceNumber) {
        store.save(invoiceNumber);
    }
}
```

This split costs an interface and a place to assemble the objects. That cost is worth paying when storage changes independently of the use case or when several callers need the same operation. It is not a reason to put an interface in front of every helper. Test boundaries that protect a real decision, not boundaries that merely add files.

**Key points**
- A dependency in compiled code is not the same as the object that receives a call at runtime.
- The application owns the port; an adapter implements it.
- Constructor injection does not fix a constructor that names the wrong type.

## Turn the Boundary Into a Test

ArchUnit reads compiled class files and makes their structure available to tests. Reading those files is called *importing*. In a dependency rule, the *origin* is the class that makes a reference and the *target* is the class it references. The rule for billing is directional: application origins must not name adapter targets. It does not forbid adapters from naming application ports.

Add these test dependencies to the course project's `pom.xml`. The JUnit Platform is the layer that discovers and runs tests through test engines. The `archunit-junit5` artifact supplies ArchUnit's engine for that platform; `junit-jupiter` supplies the ordinary JUnit test API and engine used by the fixture test.

```xml
<dependencies>
    <dependency>
        <groupId>com.tngtech.archunit</groupId>
        <artifactId>archunit-junit5</artifactId>
        <version>1.5.0</version>
        <scope>test</scope>
    </dependency>
    <dependency>
        <groupId>org.junit.jupiter</groupId>
        <artifactId>junit-jupiter</artifactId>
        <version>6.1.0</version>
        <scope>test</scope>
    </dependency>
</dependencies>
```

Write the rule once in `BillingRules.java` under `src/test/java`. An `ArchRule` combines a selection with a condition. Read this one from left to right: select application classes, inspect their dependencies, and forbid targets in adapter packages. In an ArchUnit package pattern, `..` spans zero or more package segments. The patterns therefore cover both `com.example.billing.application` and `com.example.billing.invoice.application`, including their subpackages.

```java
package com.example.billing.architecture;

import com.tngtech.archunit.lang.ArchRule;

import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.noClasses;

final class BillingRules {
    static final ArchRule APPLICATION_DOES_NOT_NAME_ADAPTERS = noClasses()
            .that().resideInAPackage("com.example.billing..application..")
            .should().dependOnClassesThat()
            .resideInAPackage("com.example.billing..adapter..")
            .because("application code owns its ports and must not choose adapters");

    private BillingRules() {
    }
}
```

The reason is part of the failure report, not part of the match. It gives the author a direction for the fix: move the storage choice out of the use case. A reason such as “to enforce architecture” would send the author back to the rule to work out what to change.

In `BillingArchitectureTest.java`, `@AnalyzeClasses` sets the import scope and `@ArchTest` marks the rule for execution. `DoNotIncludeTests` excludes standard Maven test output locations. That lets the production scan cover all of billing without treating `DirectIssueInvoice` as shipped code, even though the fixture has the same package as `IssueInvoice`.

```java
package com.example.billing.architecture;

import com.tngtech.archunit.core.importer.ImportOption;
import com.tngtech.archunit.junit.AnalyzeClasses;
import com.tngtech.archunit.junit.ArchTest;
import com.tngtech.archunit.lang.ArchRule;

@AnalyzeClasses(
        packages = "com.example.billing",
        importOptions = ImportOption.DoNotIncludeTests.class)
public class BillingArchitectureTest {
    @ArchTest
    static final ArchRule applicationDoesNotNameAdapters =
            BillingRules.APPLICATION_DOES_NOT_NAME_ADAPTERS;
}
```

```mermaid
flowchart TD
    Scope["Billing production classes"] --> Origins["Application origins"]
    Origins --> Selected{"Any application origins selected?"}
    Selected -->|no| Empty["Fail by default: empty origin selection"]
    Selected -->|yes| Targets["Direct dependency targets"]
    Targets --> Decision{"Any adapter targets?"}
    Decision -->|yes| Fail["Report forbidden references"]
    Decision -->|no| Pass["Pass the rule"]
```
1. `Billing production classes` are the compiled classes under the billing root that survive the test-output filter.
2. `Application origins` are the imported classes whose packages match the origin pattern. The example includes `IssueInvoice` and `InvoiceStore`.
3. `Direct dependency targets` are the types named by those origins. The rule checks direct references, not every type reachable through a chain of classes.
4. `Any adapter targets?` checks whether a target matches the adapter package pattern.
5. The `yes` branch reaches `Report forbidden references`, which identifies the offending origins and targets.
6. The `no` branch reaches `Pass the rule` when there are selected origins and none name adapters. An empty origin selection is a different case: ArchUnit fails it by default.

A passing scan shows that the current production classes satisfy the rule. It does not establish that the target pattern is spelled correctly. Add `BillingRuleSensitivityTest.java` to check that the same rule rejects the fixture. Assert that the failure names both classes rather than comparing the whole message: line numbers and report formatting are not what the test is protecting.

```java
package com.example.billing.architecture;

import com.example.billing.invoice.adapter.persistence.InMemoryInvoiceStore;
import com.example.billing.invoice.application.DirectIssueInvoice;
import com.tngtech.archunit.core.domain.JavaClasses;
import com.tngtech.archunit.core.importer.ClassFileImporter;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class BillingRuleSensitivityTest {
    @Test
    void rejectsAnApplicationClassThatNamesAnAdapter() {
        JavaClasses fixture = new ClassFileImporter()
                .importClasses(DirectIssueInvoice.class, InMemoryInvoiceStore.class);

        AssertionError failure = assertThrows(AssertionError.class,
                () -> BillingRules.APPLICATION_DOES_NOT_NAME_ADAPTERS.check(fixture));

        assertTrue(failure.getMessage().contains(DirectIssueInvoice.class.getName()),
                failure::getMessage);
        assertTrue(failure.getMessage().contains(InMemoryInvoiceStore.class.getName()),
                failure::getMessage);
    }
}
```

Both tests should pass: the architecture test accepts the clean production code, and the JUnit test confirms that the intentionally bad code is rejected. Keeping those results separate makes it possible to change the policy and test the change without temporarily breaking the production tree.

**Key points**
- Read a dependency rule as an origin selection followed by a target restriction.
- Import a deliberately forbidden example to prove that the rule can fail for the right reason.
- Write the reason so a developer can tell where to move the dependency.

## Under the Hood

The line `@ArchTest` does not make the Java compiler enforce the rule. Maven first compiles the application and tests into `.class` files. During test discovery, the JUnit Platform uses `ArchUnitTestEngine` to find the architecture test and identify its annotated rule field. The fluent expression builds an `ArchRule` when `BillingRules` initializes. The annotated field in `BillingArchitectureTest` references that object, which describes what to check without evaluating any application classes.

```mermaid
sequenceDiagram
    participant R as Runner
    participant E as Engine
    participant I as Importer
    participant A as ASM
    participant C as Rule
    R->>E: Discover architecture tests
    E-->>R: Return test descriptor tree
    R->>E: Execute the selected test tree
    opt No cached class model
        E->>I: Request class import
        I->>A: Read class bytes
        A-->>I: Deliver class and bytecode information to visitors
        I-->>E: Return JavaClasses
    end
    E->>C: Check cached or newly imported classes
    C-->>E: Return normally or throw AssertionError
    E-->>R: Report test result
```
1. `Runner`, the JUnit Platform running under Maven, asks `Engine` to discover architecture tests.
2. `Engine` returns a test descriptor tree that includes a test for the annotated rule field.
3. `Runner` requests execution of the selected test tree. The engine runs the rule test, not the billing application.
4. `Engine` obtains the class model from its cache when available. On a cache miss, it requests an import through `Importer`, which is `ClassFileImporter`.
5. On that import path, `Importer` gives the class bytes to `ASM`, the bytecode-reading library ArchUnit uses.
6. `ASM` delivers class-file information through visitor callbacks. It does not invoke the methods it reads.
7. `Importer` builds and returns `JavaClasses`, which the engine can reuse for compatible analyses.
8. `Engine` calls `Rule.check` with the model. `Rule` selects the origins and checks their dependency targets.
9. `Rule` returns normally on success or throws `AssertionError` on failure. A forbidden reference produces a violation report; an empty selection fails by default with a separate diagnostic.
10. `Engine` reports the result to `Runner`, which makes it visible in the build's test results.

### From bytes to dependencies

`ClassFileImporter` works from class-file locations. In the Maven layout here, the production and test classes start in separate output directories. The package root tells ArchUnit where to look, and the import option filters locations. This is why putting the fixture in a production-looking package is safe in this example: the production scan excludes its output location, not its package name.

`JavaClasses` is the imported set used for rule evaluation. A `JavaClass` describes one type in the model. A `JavaMethodCall` describes a call site, while a `Dependency` describes a structural relationship between classes. That distinction matters: a private field typed as `InMemoryInvoiceStore` violates the rule even if no method ever reads the field. Looking only for method calls would miss that coupling.

The shortcut leaves several clues in `DirectIssueInvoice.class`. The field and constructor descriptor name `InMemoryInvoiceStore`. The `issue` method contains an `invokevirtual` instruction whose symbolic target is `InMemoryInvoiceStore.save`. A *symbolic target* is the type and member named in the class file, not a recording of which object handled the call.

In `IssueInvoice.class`, the corresponding descriptors name `InvoiceStore`, and `issue` uses `invokeinterface` with `InvoiceStore.save` as its target. At runtime the JVM dispatches that call to the implementation supplied by the caller. ArchUnit does not need to know which implementation will be supplied to check the rule.

Referenced types are not always in the imported set. By default, ArchUnit can look for missing types on the test classpath. If it cannot resolve a type, it may still have its name without enough information about its hierarchy or annotations. A package-name rule can use that name; a rule that asks whether the target inherits an annotated interface needs more information. Treat test classpath changes as relevant when a metadata-sensitive rule starts behaving differently.

### From dependencies to a build result

The rule selects origin `JavaClass` objects and inspects direct edges from each origin, exposed by `JavaClass.getDirectDependenciesFromSelf()`. Each edge has a target. The condition checks the target's package, and the `noClasses()` form makes a match a violation. An indirect path through another class is not one of those outgoing edges.

`ArchRule.evaluate` returns an `EvaluationResult` for an evaluated rule, including when it finds forbidden references. Its failure report can cite source locations when the class-file metadata supports them. An empty selection throws `AssertionError` by default instead of returning a result. `ArchRule.check` uses the evaluation to turn a violation into an assertion failure. One storage choice can appear more than once in the report: the field type, the constructor parameter, and the method call are separate evidence. They do not necessarily need separate fixes.

The work belongs to the test run: reading class files, creating the model, and applying rules. It does not create Spring beans, start a server, or send requests. The JUnit integration can reuse imports within a test JVM when test classes request the same analysis. A separate Maven test fork is a separate JVM and cannot use that in-memory cache.

### See It Yourself

Compile the classes and inspect both forms with the JDK's class-file disassembler, `javap`. The `-p` option includes private members; `-c` shows the bytecode instructions. These commands use the standard Maven output directories and a Unix-style classpath separator.

```bash
mvn test-compile
javap -p -c -classpath target/classes \
  com.example.billing.invoice.application.IssueInvoice
javap -p -c -classpath target/test-classes:target/classes \
  com.example.billing.invoice.application.DirectIssueInvoice
```

Start with the type of `store`, then find the call inside `issue`. The good version names `InvoiceStore` in both places; the fixture names `InMemoryInvoiceStore`. To connect that difference to the rule, debug `rejectsAnApplicationClassThatNamesAnAdapter` and stop after `assertThrows`. Inspect `failure.getMessage()` to see how ArchUnit reports the class-file references.

**Key points**
- ArchUnit reads class files; it does not execute the application methods it inspects.
- A dependency includes type references as well as calls.
- Import scope and classpath resolution determine what the model knows.
- Use `javap` when a reported dependency is not obvious from the source.

## Keep the Rules Useful as Billing Grows

A rule can pass because the code is clean or because the test never looked at the offending class. For example, this importer checks just one origin. That scope is useful for a fixture test, but it is too narrow for a production boundary test.

```java
package com.example.billing.architecture;

import com.example.billing.invoice.application.IssueInvoice;
import com.tngtech.archunit.core.importer.ClassFileImporter;

final class NarrowImportExample {
    static void checkOnlyOneUseCase() {
        BillingRules.APPLICATION_DOES_NOT_NAME_ADAPTERS.check(
                new ClassFileImporter().importClasses(IssueInvoice.class)); // Misses other origins.
    }
}
```

Use the billing-root scan in `BillingArchitectureTest` for the production check. An empty selection fails by default, but a *partial* selection can still pass: ArchUnit cannot tell that you intended to include a second module that is missing from the test classpath. In a multi-module build, put cross-module rules in a test module whose classpath includes every module the rule claims to cover. Compiling modules in the same Maven build does not put them all on one test classpath.

### Test cycles at the feature level

The application-to-adapter rule will not catch every undesirable direction. Suppose `invoice` starts asking `reminder` to schedule a message, and `reminder` asks `invoice` for the current invoice status. Both references can satisfy the adapter rule. They still make the features depend on each other.

A *slice* is a group of classes selected by a package pattern. A *cycle* is a path of dependencies that comes back to its starting group. Checking slices lets you catch a feature cycle even if the individual classes involved do not form a class-to-class loop.

```mermaid
flowchart LR
    Invoice["invoice slice"] -->|schedule a reminder| Reminder["reminder slice"]
    Reminder -->|read invoice status| Invoice
```
1. The `invoice slice` names a type in the `reminder slice` to schedule a reminder, creating an edge from `invoice` to `reminder`.
2. The `reminder slice` names a type in the `invoice slice` to read invoice status, adding the return edge that closes the cycle.
3. Following both edges brings you back to the `invoice slice`. The slice rule flags that loop even if the two references involve different classes within each slice.

In `BillingSliceArchitectureTest.java`, `(*)` captures the first package segment after `com.example.billing`. That groups invoice application and adapter packages into one `invoice` slice and future reminder packages into a separate `reminder` slice. The `bootstrap` package introduced later is also a slice. Classes directly in `com.example.billing` have no segment to capture.

```java
package com.example.billing.architecture;

import com.tngtech.archunit.core.importer.ImportOption;
import com.tngtech.archunit.junit.AnalyzeClasses;
import com.tngtech.archunit.junit.ArchTest;
import com.tngtech.archunit.lang.ArchRule;

import static com.tngtech.archunit.library.dependencies.SlicesRuleDefinition.slices;

@AnalyzeClasses(
        packages = "com.example.billing",
        importOptions = ImportOption.DoNotIncludeTests.class)
public class BillingSliceArchitectureTest {
    @ArchTest
    static final ArchRule billingSlicesHaveNoCycles = slices()
            .matching("com.example.billing.(*)..")
            .should().beFreeOfCycles();
}
```

To break the example cycle, let `invoice` own a scheduling port and let `reminder` implement it. The wiring code supplies that implementation. `reminder` can still name the invoice types it needs, but `invoice` no longer names a reminder type. Moving both types to a package called `shared` might make the diagram pass without settling who owns the contract. Fix the direction first.

### Control the cost and the exceptions

Start with the smallest import root that contains all intended origins. Scanning unrelated packages and jars creates more model objects and can make graph rules more expensive. Keep related tests on the same scan configuration so their imports are eligible for reuse. Compare a focused test run with the full suite before changing the analysis scope to solve a slow build.

For an existing codebase, a rule that fails on every pull request is a poor gate. Start with a boundary the team can enforce or narrow a temporary exception to the actual code being migrated. Give the exception an owner and a removal condition. Excluding a whole package to hide one violation also hides the next one.

Under production load, the risk that motivated the rule still needs its own evidence. A database implementation of `InvoiceStore` could wait for a connection on every call. Slow queries could keep those connections occupied until request workers begin waiting too. The package boundary makes the storage choice easier to change; it does not stop the pool from filling up or prove that the adapter can handle the traffic.

**Key points**
- A nonempty import can still be incomplete; check that it covers every intended origin.
- A slice cycle is a feature-level loop, even when no individual class calls back into itself.
- Prefer a focused, enforceable rule to a broad scan with broad exceptions.
- Structural checks do not establish production capacity.

## What ArchUnit Is NOT

```mermaid
flowchart TD
    Feature["Invoice feature"] --> Structure["ArchUnit rule"]
    Feature --> Behavior["Behavior and load tests"]
    Feature --> Build["Compiler and module build"]
    Feature --> Review["Design review"]
```
1. `Invoice feature` is the same code examined from four different angles; none of the arrows implies an order of execution.
2. `ArchUnit rule` checks structural facts, such as whether the use case names an adapter.
3. `Behavior and load tests` execute code to check its results and how it responds to demand.
4. `Compiler and module build` decide which code can build with the dependencies made available to it.
5. `Design review` asks whether those boundaries and contracts are worth keeping, even when every automated check passes.

### A Runtime or Load Test

The architecture test cannot tell whether `IssueInvoice` saves the number it received. An implementation that saves a hard-coded number would have exactly the same package dependencies. Use an ordinary test for the value passed to the port. Here, `savedNumbers::add` supplies a store that records the call without adding a storage adapter dependency.

```java
package com.example.billing.invoice.application;

import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class IssueInvoiceTest {
    @Test
    void savesTheRequestedInvoiceNumber() {
        List<String> savedNumbers = new ArrayList<>();
        IssueInvoice issueInvoice = new IssueInvoice(savedNumbers::add);

        issueInvoice.issue("INV-1042");

        assertEquals(List.of("INV-1042"), savedNumbers);
    }
}
```

That test still says nothing about a database adapter's transaction behavior or response time. Exercise the real adapter for the first question and run a representative workload for the second. The three checks fail for different reasons, which is why they belong in different tests.

### A Compiler Boundary

An ArchUnit assertion runs after compilation. If the adapter is on the application's compile classpath, the compiler can accept the shortcut. If the architecture test is skipped, the shortcut can ship. When a forbidden dependency should be impossible to compile, put the application and adapter in separate build modules, keep the adapter off the application's compile classpath, and assemble them in a third module. ArchUnit still helps where a build boundary would be too expensive or too coarse, such as rules between features in one module.

### A Design Review

A port can satisfy the dependency rule and still expose the wrong contract. If `InvoiceStore` accepted raw SQL strings, the use case could become responsible for database queries without importing a single adapter class. The rule proves a fact about references, not that the interface expresses the right responsibilities. Review what crosses the boundary before adding rules to preserve it.

**Key points**
- Run behavior and load tests for claims that depend on executing code.
- Use build modules when a forbidden reference should not compile.
- A passing structural test does not make a contract well designed.

## Putting It All Together

Put the storage choice in a *composition root*: the place that assembles application objects and their implementations. `BillingWiring.java` is a small composition root in plain Java. In a Spring application, the same choice could live in a bean factory method. Either way, the application class receives the port through its constructor and need not know who assembled it.

```java
package com.example.billing.bootstrap;

import com.example.billing.invoice.adapter.persistence.InMemoryInvoiceStore;
import com.example.billing.invoice.application.IssueInvoice;

public final class BillingWiring {
    private BillingWiring() {
    }

    public static IssueInvoice issueInvoice() {
        return new IssueInvoice(new InMemoryInvoiceStore()); // Choose the adapter here.
    }
}
```

`BillingWiring` is inside the import root but outside the application origin pattern. The application rule therefore permits it to name both types. The slice rule sees `bootstrap` depending on `invoice`, and there is no edge back from `invoice` to `bootstrap`. Check that the code doing the assembly is outside the restricted package rather than exempting any application class that happens to instantiate an adapter.

```mermaid
flowchart TD
    Change["Billing change"] --> Compile["Compile app and tests"]
    Compile --> Test["Run architecture checks"]
    Test --> Decision{"Did any architecture test fail?"}
    Decision -->|yes| Fix["Diagnose the failed check"]
    Decision -->|no| Gate["Pass the architecture checks"]
```
1. `Billing change` includes the application code, adapter, and wiring under review.
2. `Compile app and tests` produces the class files. A forbidden dependency can compile if its target is available to the compiler.
3. `Run architecture checks` applies the rules to production classes and verifies that the boundary rule rejects the fixture.
4. `Did any architecture test fail?` checks the results of both kinds of test. The intended fixture violation makes the sensitivity test pass; missing it makes that test fail.
5. The `yes` branch reaches `Diagnose the failed check`: repair a forbidden production dependency, or investigate the rule or fixture if the expected violation was not detected.
6. The `no` branch reaches `Pass the architecture checks`. The change still needs its behavior tests and review.

Run the focused checks while editing a rule, and run the normal test suite before merging. Use a clean build after moving classes between packages so leftover class files cannot make the test report a reference that no longer exists in the source.

```bash
mvn -Dtest=BillingArchitectureTest,BillingRuleSensitivityTest,BillingSliceArchitectureTest test
mvn clean test
```

When you add the next rule, start with a dependency you would stop in review. Name the origin, the forbidden target, and the reason. Then give the rule one known violation to detect. That combination is more useful than a long list of passing checks whose failures nobody has seen.

**Key points**
- Assemble concrete implementations outside the package whose independence you want to protect.
- Run architecture checks in the normal test suite and keep a known violation as a fixture.
- Add rules for decisions you can explain and violations a developer can fix.
