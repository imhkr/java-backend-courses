# From Java 8 to Java 25

A shipping service built on Java 8 accepts a shipping code and a parcel count. One day a partner sends `"proirity"` instead of `"priority"`. The service returns zero cents: the same price it returns for legitimate pickup orders. The deployment is healthy, the request succeeds, and nobody notices until the invoices go out.

The team is already planning a move to Java 25. It could upgrade the runtime, rewrite the quote code, and update its dependencies in one release. But if quotes start failing, it would have three changes to investigate and no clean way to tell which one caused the failure.

Instead, the team runs the existing quote code on Java 25 first. It checks that valid orders still cost what they did on Java 8. That gives it a working deployment to return to before it changes the quote model.

Then it fixes the rule that let the typo through. It rejects unknown codes where they enter the service and represents accepted requests as distinct Java types. When someone adds a new shipping option later, the compiler makes them decide how to price it.

**A Java 8-to-25 migration is the staged move to a Java 25 runtime, followed by deliberate changes to the code and the Java versions it promises to support.**

## Separate the Runtime Move from the Language Move

The first question is not “Which new syntax can we use?” It is “Can our existing application run on the new runtime without changing its behavior?” The Java Development Kit, or JDK, supplies both `javac`, which compiles source into `.class` files, and `java`, which launches the Java Virtual Machine, or JVM. A `.class` file contains bytecode, the instructions the JVM executes, along with information about types and methods.

The JDK that runs your build does not have to match the oldest JDK that can run its output. For example, `javac --release 8` on JDK 25 accepts Java 8 language features, emits Java 8 class files, and checks references against the supported Java 8 platform APIs. It does not make a third-party dependency compatible with Java 8. That dependency arrives with class files and requirements of its own.

```mermaid
flowchart TD
    A["Existing Java 8 build"] --> B["Run on JDK 25"]
    B --> C["Check existing quote behavior"]
    C --> D["Compile Java 25 source"]
    D --> E["Check the new quote contract"]
```
1. Start with the **Existing Java 8 build**, so the first comparison uses the same application bytes you already know.
2. **Run on JDK 25** without first rewriting the quote code. This isolates the runtime change for the program in this lesson.
3. **Check existing quote behavior**, including known defects. If the typo still gets a zero-cent quote, you have reproduced the baseline, not fixed the defect.
4. **Compile Java 25 source** once you know the baseline runs. This is a separate decision about which language features and class file version the application can use.
5. **Check the new quote contract**. Valid requests should keep their prices; unknown requests should now fail explicitly.

Save this baseline as `src/legacy/java/com/example/shipping/LegacyQuotes.java`. The price is an integer number of cents, so the example needs no rounding rule.

```java
package com.example.shipping;

public final class LegacyQuotes {
    public static int cents(String code, int parcels) {
        if ("ground".equals(code)) {
            return parcels * 499;
        }
        if ("priority".equals(code)) {
            return parcels * 1_299;
        }
        return 0; // An unknown code gets the same price as pickup.
    }

    public static void main(String[] args) {
        System.out.println(cents("priority", 1));
        System.out.println(cents("pickup", 0));
        System.out.println(cents("proirity", 1));
    }
}
```

Run these commands first with JDK 8 selected. Then select JDK 25 and run the final `java` command again without rebuilding `out/baseline`.

```bash
mkdir -p out/baseline
javac -d out/baseline src/legacy/java/com/example/shipping/LegacyQuotes.java
java -cp out/baseline com.example.shipping.LegacyQuotes
```

Both runs print `1299`, `0`, and `0`, one value per line. That verifies a small but useful fact: the runtime move alone neither fixed nor introduced the pricing defect. If you no longer have a JDK 8 compiler, JDK 25 can compile this source with `--release 8` for the exercise. That demonstrates targeting Java 8; it is not the same test as rerunning an unchanged production artifact.

### Which Releases Matter Here?

You do not have to deploy each intermediate JDK. But knowing when a feature became permanent helps when an application and its shared libraries have different minimum Java versions.

Java 10 added `var`, which asks the compiler to infer a local variable’s static type from its initializer. Java 14 finalized switch expressions, which produce a value rather than just choosing statements to run. Java 16 finalized records, classes that declare their data components in the class header. Java 17 finalized sealed classes and interfaces, which restrict their direct subtypes.

Java 21 finalized record patterns, which match a record and bind its components to local variables, and pattern matching for `switch`, which selects branches by patterns as well as constants. Those two features let the new calculator unpack a shipping request where it prices it. Java 25 finalized a more flexible launch convention, including instance `main` methods. The last section uses one for a small check program.

**Key points**
- Move the runtime and change the source in separate steps when possible.
- `--release` sets language, class file, and platform API constraints for compilation.
- Pick features based on the oldest supported runtime for each artifact, not the JDK on your laptop.

## Put the New Syntax Behind the Input Boundary

The bug is not that the old code uses `if`. It is that pricing accepts an unverified string and gives unknown input a valid price. The input boundary is the point where data from another system enters your code. Translate the string there, then let the calculator accept only requests the application knows how to represent.

A sealed interface fits because this service owns the list of shipping options. A record fits each option because its data is small and explicit: ground and priority need a parcel count; pickup does not. Here, the contract for shipped orders allows 1 through 100 parcels. A real migration should verify that limit with callers rather than quietly introducing it as part of a rewrite.

```mermaid
flowchart TD
    I["Raw code and parcel count"] --> P["parse"]
    P -->|Unknown or missing code| E["IllegalArgumentException"]
    P -->|Known code| R["Build a QuoteRequest"]
    R -->|Invalid shipped count| E
    R -->|Valid request| C["cents"]
    C --> S["Price in cents"]
```
1. Send the **Raw code and parcel count** to **parse**, the only method that interprets the external shipping codes.
2. **parse** throws **IllegalArgumentException** for an unknown or missing code. It never turns either into pickup.
3. For a known code, **parse** moves on to **Build a QuoteRequest**, choosing the record that represents that option.
4. **Build a QuoteRequest** throws **IllegalArgumentException** if a shipped request has an invalid count. Pickup has no count to validate.
5. Pass a valid request to **cents**, which only deals with the typed options.
6. **cents** returns the **Price in cents**. A zero-cent result now means pickup, not an unrecognized string.

Save the model as `src/modern/java/com/example/shipping/QuoteRequest.java`. The constructor bodies in `Ground` and `Priority` validate the argument before it becomes a record component. That protects callers that construct a request directly, not just callers that use the parser.

```java
package com.example.shipping;

public sealed interface QuoteRequest
        permits QuoteRequest.Ground, QuoteRequest.Priority, QuoteRequest.Pickup {

    record Ground(int parcels) implements QuoteRequest {
        public Ground {
            checkParcelCount(parcels);
        }
    }

    record Priority(int parcels) implements QuoteRequest {
        public Priority {
            checkParcelCount(parcels);
        }
    }

    record Pickup() implements QuoteRequest {}

    private static void checkParcelCount(int parcels) {
        if (parcels < 1 || parcels > 100) {
            throw new IllegalArgumentException("Parcel count must be between 1 and 100");
        }
    }
}
```

Save the two operations as `src/modern/java/com/example/shipping/QuoteCalculator.java`. The two switches have different jobs. The string switch needs a `default` because outside systems can send strings you have never seen. The typed switch deliberately has no `default`. It is *exhaustive*: every permitted request type has a branch.

```java
package com.example.shipping;

public final class QuoteCalculator {
    public static QuoteRequest parse(String code, int parcels) {
        return switch (code) {
            case null -> throw new IllegalArgumentException("Shipping code is required");
            case "ground" -> new QuoteRequest.Ground(parcels);
            case "priority" -> new QuoteRequest.Priority(parcels);
            case "pickup" -> new QuoteRequest.Pickup();
            default -> throw new IllegalArgumentException("Unknown shipping code");
        };
    }

    public static int cents(QuoteRequest request) {
        return switch (request) { // No default: every permitted type needs a price.
            case QuoteRequest.Ground(int parcels) -> parcels * 499;
            case QuoteRequest.Priority(int parcels) -> parcels * 1_299;
            case QuoteRequest.Pickup() -> 0;
        };
    }
}
```

If you add `SameDay` to `QuoteRequest` and rebuild, the pricing switch will not compile until you cover it. A `default -> 0` would remove that check and recreate the old failure in a different form. The compiler can require a pricing decision, but it cannot tell whether you chose the right price.

Save `src/modern/java/com/example/shipping/QuoteDemo.java` as the entry point for inspecting the example. Although `parse` returns a `Priority` object on the first call, `var` infers `QuoteRequest` from the method’s declared return type. The variable does not acquire a new static type based on what happens at runtime.

```java
package com.example.shipping;

public final class QuoteDemo {
    public static void main(String[] args) {
        var request = QuoteCalculator.parse("priority", 1);
        System.out.println(QuoteCalculator.cents(request));
        System.out.println(QuoteCalculator.cents(QuoteCalculator.parse("ground", 2)));
        System.out.println(QuoteCalculator.cents(QuoteCalculator.parse("pickup", 0)));
    }
}
```

```bash
mkdir -p out/modern
javac --release 25 -d out/modern \
  src/modern/java/com/example/shipping/QuoteRequest.java \
  src/modern/java/com/example/shipping/QuoteCalculator.java \
  src/modern/java/com/example/shipping/QuoteDemo.java
java -cp out/modern com.example.shipping.QuoteDemo
```

The program prints `1299`, `998`, and `0`, one price per line.

**Key points**
- Reject unrecognized external values before invoking business rules.
- Put invariants in the types that own the data, not only in the parser.
- Omit a catch-all branch when a new permitted type should force a code change.

## Under the Hood

Start with `case QuoteRequest.Priority(int parcels) -> parcels * 1_299`. The compiler has to establish that the case is legal and that every permitted request is covered. At runtime, the application has a specific object and must choose a case, extract a value, and return a price. These are different jobs, done at different times.

```mermaid
sequenceDiagram
    participant J as JVM
    participant D as QuoteDemo
    participant Q as QuoteCalculator
    participant P as Priority
    participant T as Linked type-switch target
    J->>D: Start main
    D->>Q: parse priority and 1
    Q->>P: Construct Priority
    P-->>Q: Finish construction
    Q-->>D: Return request
    D->>Q: cents request
    Note over J,T: The JVM links the invokedynamic site before its target runs
    Q->>T: Classify request starting at case index 0
    T-->>Q: Return matching case index 1
    Q->>P: parcels()
    P-->>Q: Return 1
    Q-->>D: Return 1299
    D->>D: Print 1299
```
1. **JVM** starts `main` in **QuoteDemo**. The diagram follows the first quote on that application thread.
2. **QuoteDemo** calls `parse` on **QuoteCalculator** with `"priority"` and `1`. The string switch selects the branch for that exact code.
3. **QuoteCalculator** constructs a **Priority** record, passing `1` to its constructor.
4. **Priority** validates the count and stores it in its component field. Construction finishes, so **QuoteCalculator** can use the reference.
5. **QuoteCalculator** returns that reference to **QuoteDemo** as a `QuoteRequest`.
6. **QuoteDemo** passes the request back to `cents` on **QuoteCalculator**. This method uses the object itself, not the original string.
7. **QuoteCalculator** enters a type switch call site, a bytecode instruction location whose target the **JVM** links at runtime.
8. The linked target classifies the object and returns the matching case index to **QuoteCalculator**. This is an ordinary call on the same thread, not a handoff to a worker.
9. In the selected branch, **QuoteCalculator** calls `parcels()` on **Priority**.
10. **Priority** returns `1`. The branch multiplies it by `1_299`.
11. **QuoteCalculator** returns `1299` to **QuoteDemo**.
12. **QuoteDemo** prints `1299`. The other two quotes in the demo repeat the same parse-and-price sequence with different branches.

### What Exists Before the Program Starts?

During the build, `javac` checks the `permits` list and sees that the switch covers `Ground`, `Priority`, and `Pickup`. It writes that permitted subtype information into the `PermittedSubclasses` attribute of `QuoteRequest.class`. An attribute is a named piece of information inside a class file. The JVM uses this particular attribute to enforce the restriction when a direct subtype is loaded; sealing is not just a convention checked in your source tree.

For `Priority`, the compiler emits a final class extending `java.lang.Record`, a `Record` attribute describing the component, a field for the count, and the `parcels()` accessor. The compact constructor you wrote supplies the validation; the compiler supplies the assignment of the validated argument to the field. The record shape is available in the class file before there is a single request object.

The class file also declares the format version it requires. The Java 8 build uses major version `52`; the Java 25 build shown here uses `69`. A Java 8 JVM cannot load a version `69` class. It fails with `UnsupportedClassVersionError` before it can run any method in that class, even if the method you wanted to call contains nothing more than an addition.

### What Happens on the First Request?

The JVM can load classes and resolve symbolic references before the application first uses them; it can also defer resolution until a reference is used. Loading and linking a class are distinct from constructing an instance: launching the JVM does not preallocate a `Priority` request, and `parse` constructs one only when it takes the priority branch.

For the typed switch, `javac` emits an `invokedynamic` instruction for the type dispatch. The class file holds the case types and a reference to `java.lang.runtime.SwitchBootstraps.typeSwitch`. When the JVM links the instruction, it calls this *bootstrap method*, a method that supplies the executable target for the instruction. The result is a `CallSite` holding a `MethodHandle`, a typed reference to the code that classifies the selector.

The linked target takes the request and a starting case index. This switch starts at the first case and needs no second attempt: the three record types are distinct, and every component pattern accepts the full range of its declared type. After classification, the surrounding bytecode branches on the returned index. Only then does the chosen branch call the accessor. There is no per-quote map of rates or background dispatch thread.

Later calls can reuse the linked target. The JVM may also compile hot methods to native code and inline short calls, replacing a call with the called code in its optimized version. None of that promises that the new calculator will be faster. The new design gives you a compiler check and a clearer input boundary; whether allocation and dispatch costs matter depends on the workload.

### See It Yourself

Use `javap`, the JDK’s class file inspection tool, on the classes built in the previous section. Quote the nested class name so the shell does not interpret `$Priority` as a variable.

```bash
javap -classpath out/modern -v com.example.shipping.QuoteRequest
javap -classpath out/modern -v 'com.example.shipping.QuoteRequest$Priority'
javap -classpath out/modern -c -v com.example.shipping.QuoteCalculator
java -Xlog:class+load=info -cp out/modern com.example.shipping.QuoteDemo
```

Find `PermittedSubclasses` in the interface and `Record` in `Priority`. In `QuoteCalculator`, inspect `cents` for `invokedynamic`, the `SwitchBootstraps.typeSwitch` entry, and the calls to the `parcels()` accessors. The final command logs runtime class loading while the demo runs. Compare the two views: `javap` tells you what the build put in the file; class-loading logs tell you what the running JVM loaded.

**Key points**
- `javac` checks coverage at build time; the running JVM dispatches on a real object.
- Records and sealed types have explicit class file metadata.
- The type dispatch selects a branch; the branch extracts the record components.

## Migrate Without Surprises in Production

A migration can fail before startup, on the first request that uses a dependency, or only under sustained load. Those failures need different evidence. A service that starts successfully has not proved that rarely used methods will resolve, that bad input gets a deliberate response, or that the same container budget still works at peak traffic.

```mermaid
flowchart TD
    A["Run the Java 25 candidate"] --> B{"Does the exercised code link?"}
    B -->|No| C["Check runtime and dependencies"]
    B -->|Yes| D{"Does it honor the quote contract?"}
    D -->|No| E["Check boundary and pricing behavior"]
    D -->|Yes| F["Compare under representative load"]
```
1. **Run the Java 25 candidate** with the intended application and dependencies, not just the JDK installed on a developer machine.
2. Ask **Does the exercised code link?** by starting the service and calling routes that load less common code. Linking includes resolving symbolic references to the methods and types actually used.
3. If it does not link, **Check runtime and dependencies**. Find out which JVM started the process and which class file or method it could not use.
4. If it links, ask **Does it honor the quote contract?** Check valid prices and intentional rejections separately.
5. If it does not, **Check boundary and pricing behavior**. Distinguish an incorrect price from a correct rejection that the delivery layer mistakenly reports as a server failure.
6. If it does, **Compare under representative load**. Use realistic traffic and the intended CPU and memory limits before drawing a production conclusion.

### Catch the Wrong Platform API at Build Time

Suppose a shared client still supports Java 8. This probe is valid Java 25 source, but `List.of` arrived in Java 9. Save the probe as `src/probe/java/com/example/shipping/ApiFloorProbe.java`.

```java
package com.example.shipping;

import java.util.List;

public final class ApiFloorProbe {
    public static List<String> supportedCodes() {
        return List.of("ground", "priority", "pickup"); // This factory requires Java 9.
    }
}
```

With JDK 25 selected, compare these two compilations.

```bash
mkdir -p out/probe-target out/probe-release

# Wrong: these flags do not restrict the platform API used for compilation.
javac -source 8 -target 8 -d out/probe-target \
  src/probe/java/com/example/shipping/ApiFloorProbe.java

# Right: reject API references that the intended Java 8 platform does not offer.
javac --release 8 -d out/probe-release \
  src/probe/java/com/example/shipping/ApiFloorProbe.java
```

The first compilation can emit a Java 8 class file that still refers to `List.of`. A Java 8 JVM can load that class but cannot resolve the missing method when the application calls it; the call fails with `NoSuchMethodError`. The second compilation rejects the reference at build time. For a library with a Java 8 support promise, keep both the compile-time check and a test run on Java 8 with the actual dependency set.

### Deploy Exhaustive Switches with Their Types

An exhaustive switch was checked against the subtype list visible during its build. Suppose one library publishes a new `SameDay` request and a service picks up the new model without rebuilding the old calculator. If that calculator receives a `SameDay` object, the new object can be valid under the loaded interface while the old switch has no case for it. The switch can throw `MatchException`. Exhaustiveness does not keep separately deployed binaries in sync.

Keep the request model and its exhaustive consumers on compatible versions. For this service, the simplest choice is to build and deploy them together. If the quotes cross a network boundary, accepting a new shipping code is a separate compatibility decision: do not have a partner start sending it before the receiving deployment knows how to interpret it.

### Compare the Failure Paths Too

On the live path, translate a rejected quote into a client error. If each bad request instead writes a full stack trace, a partner replaying a large batch of malformed requests can fill the log pipeline and crowd out information about actual service failures. Track a count of rejected quotes, grouped by a small fixed set of reasons. Keep raw shipping codes out of metric labels; any partner can send an unbounded number of distinct strings.

Compare response latency, CPU use, memory use, and time spent reclaiming unused objects at the same traffic level. Check the slow end of the latency distribution, not just the mean. Give both versions comparable time to warm up, meaning time for frequently executed code to reach its usual optimized state. Otherwise, the comparison can reflect startup instead of steady operation.

**Key points**
- An old class file version is not proof that its API calls work on an old JVM.
- Rebuild and deploy exhaustive consumers with compatible versions of their sealed models.
- Exercise startup, infrequent paths, invalid input, and steady traffic before you expand a rollout.

## What a Java 25 Migration Is NOT

The team still has to decide which changes belong in the migration. A small change that catches a pricing mistake is worth more than a mechanical rewrite that obscures the diff.

```mermaid
flowchart TD
    A["Proposed migration change"] --> B{"Needed for compatibility?"}
    B -->|Yes| C["Fix and verify now"]
    B -->|No| D{"Solves a concrete problem?"}
    D -->|Yes| E["Test as a separate change"]
    D -->|No| F["Keep the existing code"]
```
1. Start with a **Proposed migration change**, such as updating a dependency or replacing a data class.
2. Ask **Needed for compatibility?** Find a failing build, unsupported dependency, or runtime error that makes the change necessary.
3. If yes, **Fix and verify now** so the runtime move has a working baseline.
4. If no, ask **Solves a concrete problem?** Replacing the unknown-code fallback with a deliberate rejection meets this test.
5. If it does, **Test as a separate change** so you know what improved and what to roll back.
6. If it does not, **Keep the existing code** and avoid making the migration harder to review.

### A Rewrite of Every Class

The old quote calculator needed a better boundary, not narrower syntax. A record is useful for the small, immutable data in a request. It is not a replacement for a class whose job is to change state over time or manage a connection. Leave classes alone when their existing design already expresses their job.

### A Requirement to Adopt Modules

A named Java module groups packages and declares dependencies and which packages it exposes. The *classpath* is the list of directories or archives the launcher searches for application classes; every example here uses it without adding a module descriptor. You can keep that arrangement. If an old library tries to inspect an internal JDK package that is no longer open to it, adding `module-info.java` to your service does not fix the library. Start by finding a version of the dependency that works on the new runtime.

### A Reason to Rely on Preview Features

A preview feature is available for trial before Java makes it permanent. It requires explicit opt-in and can change between releases. None of the quote code requires preview support on Java 25. If a separate project wants to experiment with a preview feature, keep that decision out of the runtime migration so it does not become a new condition for deploying or rolling back this service.

**Key points**
- Fix compatibility issues first and review design changes separately.
- Moving to a new JDK does not require moving the application to named modules.
- Prefer permanent language features for a migration with an existing production support promise.

## Putting It All Together

Finish with two comparisons. First, run the old quote code on the old and new runtimes and compare its behavior. Second, run the old and new quote code on Java 25 and check the intended contract changes. If the old artifact works on Java 8 but fails on Java 25, investigate the runtime or its environment before comparing the two builds on Java 25. If both builds run on Java 25 but a valid price differs, investigate the code change.

Save the checks as `src/modern/java/com/example/shipping/QuoteChecks.java`. This program uses a non-private instance `main` with no parameters. On Java 25, the standard launcher can construct `QuoteChecks` using its implicit no-argument constructor and invoke that method. This is a launch convention, not a new method declaration syntax; it is a useful reminder that compiling a class is not the same as testing how the intended launcher starts it.

```java
package com.example.shipping;

public final class QuoteChecks {
    void main() { // Java 25 can launch this instance method without arguments.
        expectCents("ground", 2, 998);
        expectCents("priority", 1, 1_299);
        expectCents("pickup", 0, 0);
        expectRejected("proirity", 1);
        expectRejected(null, 1);
        expectRejected("ground", 0);
        expectRejected("priority", 101);
        System.out.println("Quote checks passed");
    }

    private static void expectCents(String code, int parcels, int expected) {
        int actual = QuoteCalculator.cents(QuoteCalculator.parse(code, parcels));
        if (actual != expected) {
            throw new AssertionError(code + ": expected " + expected + ", got " + actual);
        }
    }

    private static void expectRejected(String code, int parcels) {
        try {
            QuoteCalculator.parse(code, parcels);
        } catch (IllegalArgumentException expected) {
            return;
        }
        throw new AssertionError("Expected a rejection for code " + code
                + " and parcel count " + parcels);
    }
}
```

Compile and run the checks together with the exact model and calculator you plan to use. The checks throw directly if a result is wrong, so you do not need to enable Java’s `assert` statements.

```bash
mkdir -p out/verified
javac --release 25 -d out/verified \
  src/modern/java/com/example/shipping/QuoteRequest.java \
  src/modern/java/com/example/shipping/QuoteCalculator.java \
  src/modern/java/com/example/shipping/QuoteChecks.java
java -cp out/verified com.example.shipping.QuoteChecks
```

When all checks pass, the final command prints `Quote checks passed`. That verifies the domain code, not the network behavior. For a deployed service, also test that callers receive the intended client error and that retrying an invalid shipping code does not send it through the pricing path again.

```mermaid
flowchart TD
    A["Known-good Java 8 deployment"] --> B["Verify old behavior on Java 25"]
    B --> C["Verify new quote rules"]
    C --> D["Send a small share of traffic"]
    D -->|Checks and signals agree| E["Increase traffic gradually"]
    D -->|Unexpected failures| F["Restore the prior verified build"]
```
1. Start with the **Known-good Java 8 deployment** and record its prices, failure behavior, and operating measurements.
2. **Verify old behavior on Java 25** before changing the quote rules. Keep this verified build available if you deploy it as the first step.
3. **Verify new quote rules** with the model and pricing code built together. Normal prices should stay the same; invalid codes should now be rejected.
4. **Send a small share of traffic** to the modern build. This limited rollout lets you compare real partner behavior before exposing every request to the change.
5. If checks and production signals agree, **Increase traffic gradually**. The count of deliberate rejections may rise; server failures should not rise with it.
6. If unexpected failures appear, **Restore the prior verified build**. If the runtime move is already healthy, you can roll back the quote change without returning to Java 8.

**Key points**
- Keep a runnable baseline that separates runtime changes from behavior changes.
- Test intended rejections as carefully as successful quotes.
- Roll out the new contract with explicit signals for expanding traffic or rolling back.
