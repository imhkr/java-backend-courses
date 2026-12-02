# Modules

Your checkout service starts as one Java project. The `Quote` type holds a total, `QuoteCalculator` computes it, and `TaxRules` contains the current tax formula. All three classes are `public` because they sit in different packages and need to call one another.

Then another team starts calling `TaxRules` directly. Their code compiles, but it skips the calculator’s input checks. When you change the tax formula, you discover that a class you thought was an implementation detail has become somebody else’s dependency.

You move pricing into its own JAR, the archive that carries its compiled classes. That gives pricing a separate build artifact, but it doesn’t fix access: on the classpath, where Java looks for ordinary classes, another JAR can still import a `public` class from it.

What you want is more precise: checkout should be able to call the pricing API, the packages you promise callers can use, while pricing can still call its own internal classes across package boundaries. You also want Java to report that pricing is missing at startup, not when the first checkout request arrives.

**An explicit named Java module has a descriptor that declares its dependencies and which packages it exports or opens. It can contain zero or more packages.**

## Draw the Boundary Between Callers and Implementation

The Java Platform Module System, or JPMS, is the part of Java that interprets module descriptors. The descriptor is a source file named `module-info.java`. The compiler turns it into `module-info.class`; the JAR carries that compiled descriptor alongside the classes. At compile time and run time, Java can find named modules on the *module path*, a list of locations where it looks for modules rather than loose classes.

For one module to call a public type in another, two things must be true. The caller must *read* the provider: it must have permission to refer to types in that module. And the provider must *export* the type’s package to the caller: it must make that package available for ordinary access. The usual way to establish the first rule is `requires` in the caller; the usual way to establish the second is `exports` in the provider. Neither rule replaces the usual checks on whether a type or member is `public`.

```mermaid
flowchart LR
    Checkout["Checkout module"] -->|"requires"| Pricing["Pricing module"]
    Pricing -->|"exports"| API["Pricing API"]
    Pricing -->|"does not export"| Internal["Internal package containing TaxRules"]
    API -->|"calls"| Internal
```
1. The **Checkout module** declares that it requires the **Pricing module**, so it can read it.
2. The **Pricing module** exports the **Pricing API**, so checkout can use public types and members in that package.
3. The **Pricing module** does not export the **Internal package containing TaxRules**. Even a `public` class there is not accessible to checkout by ordinary Java calls.
4. The **Pricing API** calls `TaxRules` in the **Internal package containing TaxRules**. An export controls access from other modules, not access between packages within one module.

Assume the source tree uses one directory per module. The pricing descriptor lives at `src/com.example.pricing/module-info.java`:

```java
module com.example.pricing {
    exports com.example.pricing.api;
}
```

The checkout descriptor lives at `src/com.example.checkout/module-info.java`:

```java
module com.example.checkout {
    requires com.example.pricing;
}
```

Every named module other than `java.base` implicitly depends on `java.base`, the foundational JDK module that contains `Object`, `String`, and `BigDecimal`. Neither descriptor needs to list it. Checkout exports nothing because it is an application entry point, not a library. `CheckoutMain` can still be launched with `java --module`; a package does not have to be exported for the launcher to invoke the application’s main class.

An export names one exact package. Exporting `com.example.pricing.api` does not export `com.example.pricing.api.internal`, and naming a package `internal` does not protect it. Java acts on the descriptor, not on naming conventions.

**Key points**
- `requires` establishes readability; `exports` exposes a package to readers.
- A `public` class in an unexported package can still be used within its own module.
- Package names are not hierarchical access rules: exporting a package does not export its subpackages.

## Build and Run Two Named Modules

The example quotes a subtotal plus a flat 8% tax. It uses `BigDecimal` for decimal amounts and rounds tax to two decimal places. The formula is deliberately simple; the important part is that checkout receives a result without depending on the class that computes the tax.

```mermaid
flowchart LR
    Main["CheckoutMain"] -->|"passes a subtotal"| Calculator["QuoteCalculator"]
    Calculator -->|"validates the subtotal"| Check["Amount check"]
    Check -->|"accepts a valid amount"| Rules["TaxRules"]
    Check -->|"rejects an invalid amount"| Error["Input exception"]
    Rules -->|"returns rounded tax to the calculator"| Create["Calculator constructs Quote"]
    Create -->|"returns the Quote"| Main
```
1. **CheckoutMain** passes a subtotal to **QuoteCalculator**, the public entry point in the pricing module.
2. **QuoteCalculator** runs the **Amount check** before it calls the tax formula, so all callers use the same input rules.
3. For a valid subtotal, the **Amount check** lets the call continue to **TaxRules**, which computes and rounds the tax.
4. A null or negative subtotal takes the **Input exception** branch instead; no tax is computed.
5. **TaxRules** supplies the tax to the calculator, which creates the **Quote** carrying the subtotal and tax.
6. The **Quote** returns to **CheckoutMain**, which reads and prints the total.

Put `Quote.java` in `src/com.example.pricing/com/example/pricing/api/`. It is a record, a Java type suited to carrying a fixed set of values. Both record components use types from `java.base`, so the signature does not expose the tax implementation or introduce a dependency on another application module.

```java
package com.example.pricing.api;

import java.math.BigDecimal;

public record Quote(BigDecimal subtotal, BigDecimal tax) {
    public BigDecimal total() {
        return subtotal.add(tax);
    }
}
```

Put `TaxRules.java` in `src/com.example.pricing/com/example/pricing/internal/`. The class is `public` so the calculator can call it from a different package in the same module. The pricing descriptor leaves this package unexported.

```java
package com.example.pricing.internal;

import java.math.BigDecimal;
import java.math.RoundingMode;

public final class TaxRules {
    private static final BigDecimal RATE = new BigDecimal("0.08");

    private TaxRules() {
    }

    public static BigDecimal taxFor(BigDecimal subtotal) {
        return subtotal.multiply(RATE).setScale(2, RoundingMode.HALF_UP);
    }
}
```

Put `QuoteCalculator.java` beside `Quote.java`. The calculator owns validation; callers do not need to remember a separate validation call before asking for a quote.

```java
package com.example.pricing.api;

import com.example.pricing.internal.TaxRules;
import java.math.BigDecimal;
import java.util.Objects;

public final class QuoteCalculator {
    public Quote quote(BigDecimal subtotal) {
        Objects.requireNonNull(subtotal, "subtotal");
        if (subtotal.signum() < 0) {
            throw new IllegalArgumentException("subtotal must not be negative");
        }
        return new Quote(subtotal, TaxRules.taxFor(subtotal));
    }
}
```

Put `CheckoutMain.java` in `src/com.example.checkout/com/example/checkout/`. A direct call to `com.example.pricing.internal.TaxRules.taxFor(subtotal)` would be the wrong replacement for the marked line: checkout reads pricing, but the compiler rejects access to that unexported package. The valid call goes through the API and reaches the validation step.

```java
package com.example.checkout;

import com.example.pricing.api.Quote;
import com.example.pricing.api.QuoteCalculator;
import java.math.BigDecimal;

public final class CheckoutMain {
    private CheckoutMain() {
    }

    public static void main(String[] args) {
        var subtotal = new BigDecimal("125.00");
        Quote quote = new QuoteCalculator().quote(subtotal); // Use the exported API.
        System.out.println(quote.total().toPlainString());
    }
}
```

From the project root, compile both modules with JDK 25. `--module-source-path src` tells `javac` how to find the source for each named module. The result in `out` is a pair of *exploded modules*: directories containing compiled module contents instead of JARs.

```bash
javac --module-source-path src -d out \
  --module com.example.pricing,com.example.checkout

java --module-path out \
  --module com.example.checkout/com.example.checkout.CheckoutMain
```

The command prints `135.00`. Notice that you choose **checkout** as the application to launch; you do not list pricing a second time in the launch target. Java discovers pricing by following checkout’s descriptor. That difference between what is *available* on the path and what is *required* by the launch target matters when you diagnose startup.

**Key points**
- `--module-source-path` locates module sources; `--module-path` locates compiled modules.
- Keep public APIs in exported packages and implementation types in unexported packages.
- Launch the application module by name; Java follows its declared dependencies.

## Under the Hood

Start with the line `requires com.example.pricing;`. At build time, `javac` finds the module descriptors, checks that checkout can read pricing, and checks that pricing exports `com.example.pricing.api`. The compiler emits two different things: a `module-info.class` that records the module declaration, and a `CheckoutMain.class` whose bytecode refers to `QuoteCalculator` by its class and method names. The call instruction is not a lookup by module name. Instead, module rules determine whether that ordinary class and method reference is legal.

At startup, the launcher hands the application module name to Java’s module initialization machinery. A *root module* is one from which resolution begins. Checkout is the application root here. A *configuration* is the resolved set of modules and their readability edges. A *module layer* turns such a configuration into run-time modules associated with class loaders. Java starts the application in its initial layer, called the *boot layer*.

```mermaid
sequenceDiagram
    participant Launch as Launcher
    participant Find as Module finder
    participant Config as Configuration
    participant Layer as Boot layer
    participant VM as JVM
    Launch->>Find: Locate named modules
    Find-->>Launch: Provide module references
    Launch->>Config: Resolve checkout root
    Config->>Find: Find required pricing
    Find-->>Config: Return pricing reference
    Config-->>Launch: Supply resolved graph
    Launch->>Layer: Install resolved modules
    Layer-->>Launch: Make checkout loadable
    Launch->>VM: Start checkout main
    VM->>VM: Link quote call when needed
```
1. The **Launcher** triggers startup discovery through a **Module finder**. A finder locates modules among the applicable sources, such as the application module path and the modules in the JDK image.
2. The **Module finder** supplies module references. Each reference describes a module and provides a way to read its contents; a reference is not a loaded application class.
3. The **Launcher** starts resolution with checkout as a root. The **Configuration** represents the resulting graph rather than all the files found on disk.
4. During resolution, the **Configuration** looks up the pricing dependency through the **Module finder** because checkout declares `requires com.example.pricing`.
5. The **Module finder** returns pricing’s reference. If no required pricing module is found, resolution stops and checkout’s `main` does not run.
6. Once resolution succeeds, the **Configuration** supplies the resolved graph, including checkout’s readability edge to pricing.
7. The **Launcher** causes the resolved modules to be installed in the **Boot layer**, where each instantiated module is associated with a class loader.
8. The **Boot layer** makes checkout loadable under its assigned loader. This does not mean Java has eagerly loaded all of checkout’s and pricing’s classes.
9. The **Launcher** starts checkout’s main method on the application’s main thread in the **JVM**.
10. When the **JVM** resolves the symbolic reference for the quote call, it checks the target class and method access. It can resolve the reference before the call needs it; it does not rebuild the module graph on each invocation.

The public APIs corresponding to those steps are useful for inspection. A `java.lang.module.ModuleFinder` locates `ModuleReference` objects. A reference has a `ModuleDescriptor`, which holds facts such as the module name, required modules, and exported packages. Resolution builds a `java.lang.module.Configuration`; its `ResolvedModule` objects describe dependencies between resolved modules. After the layer is installed, `ModuleLayer.boot()` gives you the boot layer, and `Class.getModule()` tells you which run-time `Module` owns a loaded class. The diagram groups the startup work by responsibility; it does not imply that application code needs to create a finder or a layer.

The graph is not a list of classes. Think of it as modules with outgoing readability edges, plus declared package access rules. Checkout reads pricing, but that edge alone does not expose `TaxRules`. The pricing module’s export applies to the API package, and the JVM still checks the ordinary access rules on the referenced class and member. If you run checkout bytecode compiled against a pricing version that exported the internal package, but deploy a version that no longer exports it, module resolution can succeed while use of that reference fails with `IllegalAccessError`.

Nor does a module imply a class loader of its own. The built-in application class loader normally defines classes for both application modules in this example. The JVM can distinguish checkout’s classes from pricing’s classes even with that shared loader. There is no worker thread per module: graph construction happens during startup, before application `main`, and the calculator runs on the calling thread. Once the method reference is linked, an ordinary quote call does not repeat module resolution. This is an access and dependency mechanism, not a per-request routing layer.

There is one more boundary worth naming. *Deep reflection* means using reflection to suppress access checks and use members that ordinary Java code cannot access, such as reading or writing a private field. Merely discovering such a member, for example with `getDeclaredField`, does not require it. `exports` does not grant it. `opens` grants reflective access to a package without making the package available for ordinary imports. A reflection-based library can therefore have permission to populate private fields in a package it cannot import. If the package is not open to that library, an attempt to suppress access checks with `setAccessible(true)` can fail with `java.lang.reflect.InaccessibleObjectException`. The narrower `trySetAccessible()` reports failure with `false` when module access prevents it.

### See It Yourself

Use `--show-module-resolution` to watch startup resolution. Then put a breakpoint on the call in `CheckoutMain.main` and evaluate `CheckoutMain.class.getModule().canRead(QuoteCalculator.class.getModule())`. It returns `true` for this example. Evaluating `QuoteCalculator.class.getModule().isExported("com.example.pricing.internal", CheckoutMain.class.getModule())` returns `false`. The two checks let you see why reading a module and accessing one of its packages are different operations.

```bash
java --show-module-resolution --module-path out \
  --module com.example.checkout/com.example.checkout.CheckoutMain
```

**Key points**
- `javac` checks declared dependencies and package access, then writes module metadata alongside ordinary class files.
- Startup resolves a graph and installs run-time modules before application `main`.
- Class loading and symbolic reference resolution are separate from module resolution.
- `exports` permits ordinary package access; `opens` permits deep reflection.

## Keep the Boundary Working in Production

When an application fails after a module change, ask when it failed: compilation, startup, an ordinary call, or reflection. A missing required module and a denied private-field lookup can both be described as “the module doesn’t work,” but the first means Java cannot construct the graph and the second means Java already constructed it.

```mermaid
flowchart TD
    Deploy["Packaged application"] --> Resolve["Resolve modules"]
    Resolve -->|"required module missing"| BootError["Startup failure"]
    Resolve -->|"graph resolves"| Run["Application code"]
    Run -->|"symbolic reference fails an access check during resolution"| LinkError["IllegalAccessError"]
    Run -->|"mapper cannot obtain private access"| ReflectError["Reflection failure"]
    Run -->|"valid subtotal and successful calculation"| Quote["Quote returned"]
```
1. The **Packaged application** starts from the compiled artifacts that actually ship. Java begins to **Resolve modules** for the chosen launch target.
2. If a required module is missing, **Resolve modules** leads to **Startup failure**. Adding retries to checkout cannot help because application code has not started.
3. If the graph resolves, Java can start **Application code**. Some class references and reflective paths may still be untouched.
4. If a compiled class reference is resolved against a deployment that no longer permits access, **Application code** can fail with **IllegalAccessError**.
5. If a mapper tries to gain access to a private member in a package not open to it, **Application code** hits a **Reflection failure**.
6. If access checks pass and the calculator successfully processes a valid subtotal, **Application code** reaches **Quote returned**.

### Keep exports narrow and test reflection explicitly

One wrong fix for the rejected `TaxRules` call is to export the internal package. The following command-line override demonstrates the same mistake without changing source. The first command lets checkout compile against the internal package; the second makes that exception available at run time. These commands work with the lesson’s layout, though the override is unnecessary for the correct `CheckoutMain`.

```bash
# Wrong fix: widen internal access at compile time and at launch.
javac --module-source-path src -d out \
  --add-exports com.example.pricing/com.example.pricing.internal=com.example.checkout \
  --module com.example.pricing,com.example.checkout

java --module-path out \
  --add-exports com.example.pricing/com.example.pricing.internal=com.example.checkout \
  --module com.example.checkout/com.example.checkout.CheckoutMain
```

The right fix is the call to `QuoteCalculator` from the previous section. If a second caller genuinely needs a separate tax operation, design and export an API for that operation. Otherwise, the flag converts an internal formula into a dependency that nobody has agreed to maintain. It is also easy for local launch scripts and production deployment manifests to disagree about the override.

Reflection deserves a different fix. If an actual mapper must access private members, open the smallest package to the specific named mapper module. Do not open an entire module to address one binding failure. For a small diagnostic, add `AccessProbe.java` beside `CheckoutMain.java` and run it as an alternate entry point. Here checkout plays the role of the reflective caller; it is not a mapper, and no change to the descriptor is needed for the probe itself.

```java
package com.example.checkout;

import com.example.pricing.api.Quote;

public final class AccessProbe {
    private AccessProbe() {
    }

    public static void main(String[] args) throws NoSuchFieldException {
        var taxField = Quote.class.getDeclaredField("tax");
        System.out.println(taxField.trySetAccessible()); // Exported is not open.
    }
}
```

After recompiling with the original commands, run the first command as written; it prints `false`. The second command prints `true` because `--add-opens` opens the API package only to checkout for that process. This is a useful way to confirm a diagnosis. For a permanent, intentional relationship between named modules, express it in the provider’s descriptor with a qualified directive, such as `opens com.example.pricing.api to com.example.checkout;` for this probe. In a real application, name the module that actually performs reflection.

```bash
java --module-path out \
  --module com.example.checkout/com.example.checkout.AccessProbe

java --module-path out \
  --add-opens com.example.pricing/com.example.pricing.api=com.example.checkout \
  --module com.example.checkout/com.example.checkout.AccessProbe
```

### Watch what crosses an API

If a module’s public API exposes a type from another module, its callers may need to read that module too. For example, if pricing returned `java.sql.Date`, checkout could not directly name that type just because pricing declared `requires java.sql;`. If a SQL type were an intentional part of the pricing contract, pricing could use `requires transitive java.sql;` to make every module that reads pricing also read `java.sql`. The directive is not a convenience for implementation dependencies. Here the better decision is to keep SQL out of the pricing API: a quote is a business result, not a database row.

Test the same module path you deploy. A classpath-only build can accept an import that the module-path build rejects. A startup test catches a missing required module, but it does not prove that every mapper can access private fields. Run an integration test that exercises the actual binding path. If the first request needing a rarely used mapper arrives during a traffic spike, a forced access failure can turn into repeated request errors and noisy retries even though the process started successfully.

**Key points**
- Diagnose missing modules at startup separately from failures in ordinary or reflective access.
- Prefer the exported API to `--add-exports`; reserve `--add-opens` for targeted reflection needs.
- Use `requires transitive` for deliberate API dependencies, not to simplify internal wiring.
- Test the packaged module-path launch and exercise code paths that use reflection.

## What Java Modules Is NOT

```mermaid
flowchart LR
    Question["What problem are you solving?"] -->|"Package access"| Modules["Java modules"]
    Question -->|"Artifact versions"| Build["Build dependency management"]
    Question -->|"Untrusted code"| Isolation["Process isolation"]
    Question -->|"Package a deployable app"| Artifact["Application packaging"]
```
1. Start at **What problem are you solving?** Choose the boundary based on the failure you want to prevent.
2. For **Package access**, use **Java modules** to declare which modules can read each other and which packages are exposed.
3. For **Artifact versions**, use **Build dependency management** to select and download compatible dependencies before Java starts.
4. For **Untrusted code**, use **Process isolation** with operating-system controls rather than relying on the module graph.
5. To **Package a deployable app**, use **Application packaging** to produce and launch the required files; a descriptor alone does not produce a deployment.

### Not a Version Resolver

`requires com.example.pricing;` names a module, not a Maven coordinate or a version range. Maven or Gradle decides which artifact version to put on the module path. JPMS checks the graph it receives. Do not put two versions of the same library on the path and expect Java to choose whichever version is compatible with each caller.

During migration, a nonmodular JAR placed on the module path can become an *automatic module*: Java derives a module identity, using `Automatic-Module-Name` from its manifest when present, and exports all its packages. That helps named code consume older libraries, but it does not give those libraries carefully designed API boundaries. A name derived from a JAR filename can also change when the filename changes. Inspect what you actually ship instead of guessing the name from its Maven coordinates.

```bash
jar --create --file pricing.jar -C out/com.example.pricing .
jar --describe-module --file pricing.jar
```

### Not a Sandbox

A sandbox limits what untrusted code can do. Hiding `TaxRules` from checkout does not restrict file access, network calls, CPU time, or memory use. Both modules still run in one process under that process’s operating-system identity. Use module boundaries for code ownership and access checks. If the requirement is to limit the effects of untrusted code, choose a separate process with explicit restrictions.

### Not a Requirement for Every Java Application

Classpath code belongs to an *unnamed module*, which has no `module-info.class` descriptor. A modular JAR placed on the classpath is treated as classpath content, so running the same application there does not enforce its declared exports. Nor does adding a descriptor make a framework’s reflective access needs disappear. If a small application has no meaningful library boundary and many dependencies that are not ready for the module path, the migration cost can outweigh the benefit. Keep the classpath until you have a boundary worth enforcing and can test it with the real deployment command.

**Key points**
- Build tools select artifact versions; JPMS resolves named modules from what is available.
- A module boundary is not a security sandbox or a resource limit.
- Putting a modular JAR on the classpath does not enforce its descriptor’s exports.

## Putting It All Together

Start with a boundary another team can understand. Checkout requests a quote; pricing owns validation and the rules that calculate it. Make `com.example.pricing.api` the supported contract, keep `com.example.pricing.internal` unexported, and have checkout declare exactly the dependency it uses. You get a compile-time check for new callers and a startup check that the required module exists.

```mermaid
flowchart LR
    API["Exported quote API"] --> Consumer["Checkout requires pricing"]
    Consumer --> Compile["Compile both modules"]
    Compile --> Boot["Launch checkout"]
    Boot --> Smoke["Exercise a quote"]
    Smoke --> Review["Review access changes"]
```
1. Define the **Exported quote API** around the result callers need, not around the tax implementation.
2. Declare **Checkout requires pricing** so checkout can read that API without a path to the internal package.
3. **Compile both modules** to verify that callers stay within the exported contract.
4. **Launch checkout** from the packaged module path to verify that startup can resolve pricing.
5. **Exercise a quote** to confirm the result and reach the relevant run-time access checks; include reflection in the test if the application relies on it.
6. **Review access changes** when a new export, open package, or transitive dependency appears. Each one grants callers something they can come to depend on.

To verify the deployment boundary rather than just the source layout, package checkout as a second modular JAR and run with only the two artifacts. Use the `pricing.jar` created in the previous section. The `:` in the module path is the separator on macOS and Linux; use `;` on Windows.

```bash
jar --create --file checkout.jar -C out/com.example.checkout .

java --module-path pricing.jar:checkout.jar \
  --module com.example.checkout/com.example.checkout.CheckoutMain
```

The packaged application still prints `135.00`. As a negative check, run the same command with `--module-path checkout.jar`. Startup fails because `com.example.pricing` is required and absent. For a separate compile-time check, replace the calculator call with the direct `TaxRules` call and compile without overrides. That fails for a different reason: pricing is present and readable, but its internal package is not exported. Together, these checks establish what the split into two JARs alone never did.

**Key points**
- Design the package boundary first, then encode it with `exports` and `requires`.
- Verify both a successful packaged launch and failure when a required module is absent.
- Treat a new export, open package, or transitive dependency as a change to the module’s contract.
