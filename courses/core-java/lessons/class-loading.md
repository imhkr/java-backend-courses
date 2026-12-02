# Class Loading

You add a CSV export plugin to a Java reporting service. The service finds `com.example.loading.CsvExporter` in the plugin JAR, creates an instance, and then fails to cast it to `com.example.loading.ReportExporter`. The exception names an interface that you can see in both projects. You start by checking the imports, but they match.

The problem is that the host and the plugin each defined their own copy of `ReportExporter`. The JVM sees two interfaces, even though their names and class files match. The fix is to give the host and plugin one shared interface and give each plugin its own loader for its implementation.

That fixes the cast, but the first export still stalls. A static initializer in the plugin opens a network connection. One request runs that initializer while other requests that need the same class wait. Moving the connection out of static initialization lets the service prepare the plugin before accepting work for it.

When you replace the plugin, the old version still hangs around. Closing its JAR loader releases file resources, but a running task still holds an old exporter. These are three different questions: who defines a type, when its startup code runs, and what keeps it alive.

**Class loading makes a runtime type available. For an ordinary named class or interface, its identity is its binary name together with its defining loader.**

## One Name, Two Types

A *class loader* finds class definitions, usually as bytes from a directory or JAR, and may ask the JVM to turn those bytes into a runtime type. A *binary name* is the name used to identify the definition, such as `com.example.loading.ReportExporter`. The *defining loader* is the loader that actually defines that type, not necessarily the loader that received the original request. Your Java code can inspect the resulting type through its `Class<?>` object.

The usual search rule is *parent-first delegation*: before looking in its own locations, a loader asks its parent to find the class. A parent is another loader chosen when the child is created. Parent-first is what the default `ClassLoader.loadClass` implementation does, not something the JVM forces every custom loader to do. In a plugin system, that distinction lets you share types at the boundary without putting all plugin implementations on one class path.

```mermaid
flowchart LR
    Host["Host loader: ReportExporter"]
    Blue["Blue loader: CsvExporter"]
    Green["Green loader: CsvExporter"]
    Blue -->|delegates ReportExporter| Host
    Green -->|delegates ReportExporter| Host
```

1. The Host loader defines `ReportExporter`, the interface that the reporting service uses to call plugins.
2. The Blue loader defines its own `CsvExporter` but delegates `ReportExporter` to the Host loader, so the host can cast a Blue instance to its interface.
3. The Green loader makes the same delegation and defines a separate `CsvExporter`. Blue and Green share an interface, not an implementation type, so the host can run both versions side by side.

The Java 25 runtime has three built-in loaders worth recognizing. The *bootstrap loader* defines core types such as `java.lang.String`; `String.class.getClassLoader()` returns `null` to represent it. The *platform loader* defines selected Java platform classes. The *application loader* normally defines classes on the application's class path. In this lesson the host runs on the application loader, with each plugin loader using it as a parent.

Every type named in the shared API's method signatures needs a consistent definition across the boundary, not just the interface itself. If `ReportExporter` took an `ExportRequest`, that parameter type would also belong with the host API. Otherwise you can get more than a failed cast: when linking a call, the JVM may reject conflicting type definitions with a `LinkageError` rather than let code disagree about a method's signature. The example uses `String` so the only custom boundary type is `ReportExporter`.

This arrangement also has a trade-off. If you put a library on the host class path, parent-first delegation can make a plugin use the host version even when the plugin JAR contains a different one. Keep the shared API narrow and keep private dependencies off the host class path. If one class path and a normal deployment already meet your needs, a plugin loader adds runtime failure modes without buying you anything.

**Key points**
- For an ordinary named class or interface, the binary name plus the defining loader identifies the runtime type.
- Put interfaces and other boundary types in the shared parent.
- Keep plugin implementations and their private dependencies out of the host class path.

## Build a Plugin Boundary

Use two output directories so you can see what the host and plugin can actually find. Save the following interface in `src/host/com/example/loading/ReportExporter.java`. Its one method takes a report ID and returns a line of text; there is no framework or file format library to distract from the loader behavior.

```java
package com.example.loading;

public interface ReportExporter {
    String export(String reportId);
}
```

Save the implementation in `src/plugin/com/example/loading/CsvExporter.java`. Its package matches the host interface on purpose: a package declaration does not give both classes the same defining loader. The initializer prints once on successful class initialization, so you can tell when the plugin starts executing code.

```java
package com.example.loading;

public final class CsvExporter implements ReportExporter {
    static {
        System.out.println("CsvExporter initialized");
    }

    @Override
    public String export(String reportId) {
        return "report_id," + reportId;
    }
}
```

Here is the wrong wiring. Save it in `src/host/com/example/loading/IsolatedExporterHost.java`. Passing `null` as the parent means the loader does not delegate to the host's application loader; bootstrap classes remain available. To demonstrate the duplicate definition, pass this program a JAR containing both the implementation and a copy of the shared interface. With a clean JAR containing only the implementation, this wiring would fail earlier because the plugin could not find `ReportExporter`.

```java
package com.example.loading;

import java.net.URL;
import java.net.URLClassLoader;
import java.nio.file.Path;

public final class IsolatedExporterHost {
    public static void main(String[] args) throws ReflectiveOperationException,
            java.io.IOException {
        URL pluginJar = Path.of(args[0]).toUri().toURL();
        try (var loader = new URLClassLoader(new URL[]{pluginJar}, null)) {
            Class<?> type = Class.forName("com.example.loading.CsvExporter", false, loader);
            System.out.println("same API type: " + (type.getInterfaces()[0] == ReportExporter.class));
            ReportExporter exporter = type.asSubclass(ReportExporter.class) // Wrong: distinct API types.
                    .getConstructor()
                    .newInstance();
            System.out.println(exporter.export("R-104"));
        }
    }
}
```

Use `Class.asSubclass` to check compatibility *before* constructing anything. It returns the same `Class` object with a narrower generic type if the candidate is assignable to the host interface; otherwise it throws `ClassCastException`. It does not check whether the candidate can be instantiated. Because `Class.forName` receives `false` for its initialization flag, the wrong wiring prints `same API type: false` and fails the check without printing `CsvExporter initialized`. Finding a class and proving it is usable are separate steps.

For the corrected wiring, save this version in `src/host/com/example/loading/SharedExporterHost.java`. The loader that defined the host interface is also the plugin loader's parent. The JAR should contain only plugin code, although parent-first delegation also prevents an accidental copy of the interface in the JAR from defining a second type here.

```java
package com.example.loading;

import java.io.IOException;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.file.Path;

public final class SharedExporterHost {
    public static void main(String[] args) throws IOException, ReflectiveOperationException {
        URL pluginJar = Path.of(args[0]).toUri().toURL();
        ClassLoader apiLoader = ReportExporter.class.getClassLoader();
        try (var loader = new URLClassLoader("csv-plugin", new URL[]{pluginJar}, apiLoader)) {
            Class<?> candidate = Class.forName("com.example.loading.CsvExporter", false, loader);
            Class<? extends ReportExporter> type = candidate.asSubclass(ReportExporter.class);
            System.out.println("Plugin type checked");
            ReportExporter exporter = type.getConstructor().newInstance(); // Initializes the class.
            System.out.println(exporter.export("R-104"));
        }
    }
}
```

```mermaid
flowchart TD
    Lookup["Find CsvExporter without initialization"]
    Check["Check against host ReportExporter"]
    Reject["Reject incompatible type"]
    Init["Initialize and construct exporter"]
    Call["Export report R-104"]
    Lookup --> Check
    Check -->|different API type| Reject
    Check -->|shared API type| Init
    Init -->|construction succeeds| Call
```

1. Find CsvExporter without initialization so the host can inspect the type before it runs the plugin's static code.
2. Check against host ReportExporter with `asSubclass`, using the host's actual `Class` object rather than comparing names.
3. Reject incompatible type if the plugin implemented a different `ReportExporter`. No constructor runs on this path.
4. Initialize and construct exporter if the type check passes. Reflective construction triggers initialization if the JVM has not already done it.
5. Export report R-104 only after initialization and construction succeed. At this point the host can make a normal interface call.

Build and run the two cases with the Java 25 JDK. The plugin compiler sees the host API through `-cp out/host`, but its output goes into `out/plugin`. The second JAR deliberately includes the API class to reproduce the bad deployment. The failing command goes last so you can run the block in order.

```bash
javac -d out/host src/host/com/example/loading/*.java
javac -cp out/host -d out/plugin src/plugin/com/example/loading/CsvExporter.java

jar --create --file out/csv-plugin.jar -C out/plugin .
jar --create --file out/csv-duplicate.jar \
  -C out/plugin . -C out/host com/example/loading/ReportExporter.class

java -cp out/host com.example.loading.SharedExporterHost out/csv-plugin.jar
java -cp out/host com.example.loading.IsolatedExporterHost out/csv-duplicate.jar
```

The successful command prints `Plugin type checked`, `CsvExporter initialized`, and `report_id,R-104`, in that order. The two JARs let you distinguish a packaging problem from a delegation problem. Inspect an unexpected artifact with `jar --list --file out/csv-duplicate.jar`; seeing the API in that JAR explains how an isolated loader can define it, but the cast depends on which loader actually did.

**Key points**
- Compile against the host API without repackaging it in the plugin.
- Check the candidate with `asSubclass` before calling a constructor.
- Keep the loader open for as long as its plugin may need to find classes or resources.

## Under the Hood

Follow the corrected example from `Class.forName` to `export`. The distinction to keep in view is between *loading*, which obtains the definition, *linking*, which makes the definition usable by the JVM, and *initialization*, which runs the class's static startup code. These steps have ordering requirements, but the JVM need not finish resolving every reference before you see a `Class` object.

```mermaid
sequenceDiagram
    participant Host as Host thread
    participant JVM as JVM
    participant Plug as Plugin loader
    participant ParP as Host loader
    Host->>JVM: Find type without init
    JVM->>Plug: Load CsvExporter
    Plug->>ParP: Ask for CsvExporter
    ParP-->>Plug: Class not found
    Plug->>JVM: Define from JAR bytes
    JVM->>Plug: Load ReportExporter
    Plug->>ParP: Ask for ReportExporter
    ParP-->>Plug: Shared API type
    Plug-->>JVM: Shared API type
    JVM-->>Plug: CsvExporter type
    Plug-->>JVM: CsvExporter type
    JVM-->>Host: Class object
    Host->>JVM: Check subtype
    JVM-->>Host: Compatible type
    Host->>JVM: Construct exporter
    JVM-->>Host: Initialized instance
    participant Exporter as CsvExporter instance
    Host->>Exporter: export("R-104")
    Exporter-->>Host: report_id,R-104
```

1. Host thread calls `Class.forName` with the binary name, `false`, and Plugin loader. JVM asks Plugin loader to load `CsvExporter`; it does not request that the class be initialized.
2. Plugin loader asks Host loader for `CsvExporter`. Host loader reports that it cannot find the class because the implementation is not on the host class path.
3. Plugin loader finds the class bytes in the JAR and asks JVM to define the type. While deriving the class, JVM needs its direct superinterface, so it asks Plugin loader to load `ReportExporter`.
4. Plugin loader delegates that name to Host loader, receives the shared API type, and returns it to JVM. That makes the host's interface the one implemented by `CsvExporter`.
5. JVM returns the newly defined `CsvExporter` type to Plugin loader. Plugin loader returns it to JVM, and the original `Class.forName` call hands Host thread its `Class` object.
6. Host thread uses `asSubclass` to check the candidate against the shared interface. JVM recognizes the subtype relationship and the check returns a compatible type without initializing `CsvExporter`.
7. Host thread invokes the no-argument constructor through reflection. JVM first ensures the class is initialized, then construction runs and Host thread receives the instance. The diagram omits the already available `Object` superclass and the reflection calls that obtain the constructor.

### Loading: from a name to a definition

Creating a `URLClassLoader` sets up a search path and a parent; it does not scan the JAR and define every class at host startup. The original request for `CsvExporter` runs on the thread calling `Class.forName`. With the default `ClassLoader.loadClass` algorithm, the loader uses `getClassLoadingLock(name)` to coordinate loading and calls `findLoadedClass(name)` first. On a miss it asks the parent, or checks the bootstrap loader if the parent is `null`. Only if that lookup cannot find the class does it call its own `findClass(name)`. The lock coordinates requests for a definition; it is not the lock that coordinates static initialization.

`URLClassLoader.findClass` looks for a resource such as `com/example/loading/CsvExporter.class` and passes its bytes for definition. The JVM parses the class file and creates internal type metadata and a `Class` object. The class file contains a *constant pool*, a table that includes literals and symbolic references such as class names and method signatures. The JVM builds a runtime representation of that pool; a symbolic reference is not yet a direct reference to the runtime class or method it names.

A loader that starts a successful load can be recorded as an *initiating loader* even when it delegates the definition. In the example, the Plugin loader initiates a request for `ReportExporter`, but Host loader defines the interface. `getClassLoader()` reports the defining loader. This is why checking `candidate.getClassLoader()` tells you who defined `CsvExporter`, not who defined every type it uses.

### Linking: check the definition and connect references

Linking includes *verification*, *preparation*, and *resolution*. Verification checks the binary's structural and type-safety rules; for example, the instructions cannot use an integer on the operand stack as if it were an object reference. Preparation allocates class-level storage for static fields and gives those fields their default values, such as zero for an `int` or `null` for a reference. Preparation does not execute your Java static initializer.

Resolution turns symbolic references into runtime classes, fields, or methods and checks whether those references are legal. The JVM may resolve some references early and others when code first uses them. The direct superclass and direct interfaces are needed when deriving a class, but a reference to a formatter inside `export` may not be needed until the first call. A successful `Class.forName` is not proof that every execution path in the plugin can find its dependencies.

In HotSpot, the JVM implementation used for the diagnostic commands later in this lesson, internal type metadata consumes native memory in *Metaspace*. The `Class` object that Java code sees is a heap object. Those are different costs: retaining old loaders can keep both heap objects and native class metadata alive.

### Initialization: one thread runs the code

When the compiler needs to emit code for static field initializers and static blocks, it places that code in a special class-file method named `<clinit>`. Before reflective construction, the JVM ensures the class has been verified and prepared and that required initializations have happened. Those include the superclass and any superinterfaces that declare a non-abstract, non-static method, such as a default method. Static interface methods do not count. The example's `ReportExporter` declares no default method.

The JVM coordinates initialization per runtime type. The thread that takes responsibility marks initialization as in progress, runs the required code, and marks the type initialized on success. Other threads that need that same class initialized wait for the result; they do not rerun `<clinit>`. A thread that recursively requests initialization of the class it is already initializing does not wait on itself. The result of successful initialization is visible to threads that subsequently use the initialized class. Two loaders defining `CsvExporter` create two runtime types, so each has a separate initialization and separate static state.

Not every mention of a class triggers initialization. Constructing an instance triggers initialization of its class if needed. Calling a static method or reading a nonconstant static field triggers initialization of the class or interface that actually declares the member. A class literal such as `CsvExporter.class` does not. Reading a compile-time constant can be even less obvious: the caller may contain the value directly and never read the field at runtime.

### See It Yourself

Inspect the class file, then run the plugin on HotSpot with class-load and initialization logging. The filter keeps lines mentioning `CsvExporter`, including the program's own print.

```bash
javap -p -c -classpath out/plugin com.example.loading.CsvExporter

java -Xlog:class+load=info,class+init=info -cp out/host \
  com.example.loading.SharedExporterHost out/csv-plugin.jar 2>&1 |
  rg 'CsvExporter|Plugin type checked'
```

In `javap`, look for `static {};`, which is how it displays the static initializer, and for its call to `PrintStream.println`. In the log, find the load event before `Plugin type checked` and the initialization event after it. The `CsvExporter initialized` line comes from your code, not the JVM logger. You can also put a breakpoint in the static block to see the reflective constructor call on the initiating thread's stack.

**Key points**
- Loading makes a type available; it does not run its static initializer.
- Verification and preparation precede initialization, but some references may resolve on first use.
- Initialization is once per runtime type, and concurrent callers can wait for it.
- Use `javap` and HotSpot's unified logs to separate definition from execution.

## Failures Under Load

Imagine that initialization fetches an export schema from a remote service. If that service slows down, many request threads can pile up at the same class initialization while one thread performs the fetch. If the fetch throws an unchecked exception other than an `Error`, the first caller normally sees `ExceptionInInitializerError`. Later initialization attempts in the same defining loader fail with `NoClassDefFoundError`; they do not retry the fetch. A missing class definition can also produce `NoClassDefFoundError`, so preserve the first failure and its cause rather than diagnosing from the last request's exception.

```mermaid
flowchart TD
    First["First export request"]
    Init["Class initializer fetches schema"]
    Peer["Concurrent export requests"]
    Wait["Wait for initialization"]
    Ready["Class initialized"]
    Bad["Class marked erroneous"]
    First --> Init
    Peer --> Wait
    Init -->|initialization completes normally| Ready
    Init -->|initializer fails with an uncaught throwable| Bad
    Wait -->|initialization succeeds| Ready
    Wait -->|initialization fails| Bad
```

1. First export request triggers initialization, and Class initializer fetches schema on that request's thread.
2. Concurrent export requests that require the same initialized class reach Wait for initialization instead of starting their own fetches.
3. If the fetch succeeds and initialization finishes normally, Class initialized lets the first request and the waiting requests proceed.
4. If the fetch throws and the exception escapes the initializer, Class marked erroneous means the first request gets the initialization failure and the waiting requests fail rather than retrying. Later requests against that type also fail.

Here is a small failure you can reproduce without a remote service. Save this as `src/host/com/example/loading/StaticSchemaExporter.java`. The system property stands in for configuration that might not be ready when the class is first used.

```java
package com.example.loading;

import java.util.Objects;

public final class StaticSchemaExporter {
    private static final String HEADER = Objects.requireNonNull(
            System.getProperty("reports.csv.header"), "Missing reports.csv.header"); // Wrong: fallible setup here.

    public String export(String reportId) {
        return HEADER + "," + reportId;
    }
}
```

Put both guarded construction attempts in a **different** class so the first attempt triggers `StaticSchemaExporter` initialization inside a `try` block. Save this driver in `src/host/com/example/loading/SchemaFailureDemo.java`. Compile it with `StaticSchemaExporter` and launch the driver in a fresh JVM. It prints `ExceptionInInitializerError` and then `NoClassDefFoundError`.

```java
package com.example.loading;

public final class SchemaFailureDemo {
    public static void main(String[] args) {
        System.clearProperty("reports.csv.header");
        try {
            new StaticSchemaExporter();
        } catch (ExceptionInInitializerError failure) {
            System.out.println(failure.getClass().getSimpleName());
        }

        System.setProperty("reports.csv.header", "report_id");
        try {
            new StaticSchemaExporter();
        } catch (NoClassDefFoundError failure) {
            System.out.println(failure.getClass().getSimpleName());
        }
    }
}
```

Keep the setup failure in ordinary code instead. A constructor can validate a supplied schema; a caller can obtain it first with a deadline and decide whether to retry or keep the old plugin. The class remains usable even if one construction attempt fails. Save this in `src/host/com/example/loading/ConfiguredSchemaExporter.java`.

```java
package com.example.loading;

import java.util.Objects;

public final class ConfiguredSchemaExporter implements ReportExporter {
    private final String header;

    public ConfiguredSchemaExporter(String header) {
        this.header = Objects.requireNonNull(header, "Missing CSV header"); // Rejects this instance only.
    }

    @Override
    public String export(String reportId) {
        return header + "," + reportId;
    }

    public static void main(String[] args) {
        try {
            new ConfiguredSchemaExporter(null);
        } catch (NullPointerException failure) {
            System.out.println(failure.getMessage());
        }

        ReportExporter exporter = new ConfiguredSchemaExporter("report_id");
        System.out.println(exporter.export("R-104"));
    }
}
```

For the corrected class, the first attempt prints `Missing CSV header`; the second prints `report_id,R-104`. In a service, read and validate the configuration before publishing the instance. Moving a remote fetch into a constructor but still doing it on the first request would remove the JVM initialization failure mode without solving the request latency problem.

Class loading failures have other causes. `ClassNotFoundException` is the checked exception you can get when an explicit lookup, such as `Class.forName`, cannot find its requested class. `NoSuchMethodError` can mean the class was found but the runtime version does not provide the method that a caller compiled against. For that case, log the defining loader and code source for the affected types and inspect the deployed JARs. Adding a retry will not make an incompatible method appear.

**Key points**
- Keep network calls and other retryable setup out of static initialization.
- Capture the original initialization failure before later errors obscure it.
- Validate and prepare plugins before request threads can use them.
- A class being present does not prove it has the methods a caller expects.

## What Class Loading Is NOT

```mermaid
flowchart TD
    Need["What do you need to change"]
    Bytes["Start a new plugin version"]
    Stop["Retire a plugin version"]
    Trust["Run untrusted plugin code"]
    New["Define it with a fresh loader"]
    Release["Drain work and remove references"]
    Process["Use a restricted process"]
    Need --> Bytes --> New
    Need --> Stop --> Release
    Need --> Trust --> Process
```

1. What do you need to change separates three goals that are easy to confuse because they all come up at a plugin boundary.
2. Start a new plugin version leads to Define it with a fresh loader. The new definition can coexist with an older type of the same name.
3. Retire a plugin version leads to Drain work and remove references. Closing the JAR is a resource operation, not a signal to erase live types.
4. Run untrusted plugin code leads to Use a restricted process. A separate loader gives names their own scope, not code its own operating-system permissions.

### Not a way to overwrite a live class

Replacing `csv-plugin.jar` on disk does not replace the `CsvExporter` definition inside an existing loader. Once the loader has loaded the class, subsequent lookups can return the existing type. Existing instances still have that type. Use distinct artifact names for releases, such as `csv-plugin-42.jar` and `csv-plugin-43.jar`, and create a fresh loader for the new version. During a rollout, both versions can consume memory and hold resources, so do not start an unbounded number of replacements.

### Not the same as unloading

`URLClassLoader.close()` releases resources opened by the loader; already loaded classes remain usable. Do not close the loader while its plugin can still make a first reference to a class or resource in the JAR. For ordinary named plugin classes such as `CsvExporter`, the defining loader must become reclaimable before the JVM can unload them. A task queued in the host, a callback in a host registry, or a live thread with the old loader as its context loader can prevent that.

A *thread context class loader* is a loader stored on a `Thread` that cooperating libraries can consult for discovery; it does not replace the defining loader the JVM uses for ordinary symbolic references. If a library needs a temporary context loader during a call, restore the previous value even when the call fails. Save this helper as `src/host/com/example/loading/PluginCalls.java`.

```java
package com.example.loading;

public final class PluginCalls {
    public static void runWithLoader(ClassLoader loader, Runnable action) {
        Thread thread = Thread.currentThread();
        ClassLoader previous = thread.getContextClassLoader();
        thread.setContextClassLoader(loader);
        try {
            action.run();
        } finally {
            thread.setContextClassLoader(previous); // Do not leave a pool thread holding the plugin.
        }
    }
}
```

This protects the current thread, not threads the plugin starts. If plugin-owned threads inherit its context loader or keep running plugin code, stop them as part of retirement. Also clear callbacks and thread-local values that the host can still reach. A cycle among objects that no live code can reach is not itself a leak; a reference path from live host state is what matters.

### Not a security boundary

Plugin code runs in the host process. A loader controls which class definitions it finds, not whether code with access to a host resource can use it. Even the `null` parent in the bad example leaves core JDK types available. If you do not trust the plugin author, run the plugin in a separate process with restricted filesystem and network access, and give it only the data needed through an explicit protocol. That costs serialization and an extra process to operate; a second loader does not provide those restrictions for free.

**Key points**
- A fresh loader defines a new version; it does not mutate old instances.
- Closing a loader releases resources but does not force class unloading.
- Loader isolation separates type names, not process permissions.

## Putting It All Together

Treat a version change as a handoff, not a file replacement. Build the next version without disturbing the current one. Check its type, construct it, and run a representative export while the old version still serves requests. A representative call catches some dependencies that a type check cannot, although no single call proves every path will link.

```mermaid
flowchart TD
    Open["Open candidate loader"]
    Verify["Validate type and warm export"]
    Switch["Publish candidate"]
    Drain["Drain old requests"]
    Close["Close and release old loader"]
    Keep["Keep current version"]
    Discard["Close and release rejected candidate loader"]
    Open --> Verify
    Verify -->|fails| Keep --> Discard
    Verify -->|passes| Switch
    Switch --> Drain --> Close
```

1. Open candidate loader with the host API loader as parent and a versioned JAR as its search path.
2. Validate type and warm export by checking the interface, constructing the exporter, and running a representative request outside the live request path.
3. If preparation fails, Keep current version serving and close and release the rejected candidate.
4. If preparation passes, Publish candidate so new requests select it rather than the old version.
5. Drain old requests that already selected the old version. Stop its background work and unregister its callbacks before retiring it.
6. Close and release old loader after no work needs it. Drop host references so the JVM can eventually reclaim it and unload its classes.

Publication and retirement need different guarantees. An atomic reference can hand new callers a consistent version, but replacing the reference does not prove that a caller has finished with the old value. Protect the old version until all requests that selected it have finished, for example with a request count updated under the same lock that selects and retires the active version. Do the export itself outside that lock so a slow plugin does not serialize unrelated requests. If you cannot bound how long a plugin keeps work alive, a restart-based deployment is often easier to operate than in-process replacement.

On HotSpot, start by identifying which loader owns a suspicious type. When multiple replacements leave memory climbing, compare the loader statistics between rollouts, after old traffic has drained. For a longer-running host, use the JVM's process ID in place of `12345`.

```bash
jcmd 12345 VM.classloader_stats
```

The command reports class counts and Metaspace usage by loader. It does not tell you which object retains an old loader, and a loader can remain visible until a garbage collection that unloads classes. Use `-Xlog:class+unload=info` at startup to observe actual unload events. If old plugin loaders remain across repeated replacements and collections, inspect heap reference paths from live host objects or threads instead of repeatedly closing the same JAR.

The useful test is not just that the new version starts. Make one request hold the old version while you publish the new one. A second request should use the new version, the first should still finish, and the old loader should close only after that first request leaves. That is where type identity, initialization, and lifetime come together in a design you can operate.

**Key points**
- Prepare and exercise each candidate before sending it live traffic.
- Publish the new version before draining the old one; close only after the drain.
- Diagnose retained versions by loader and reference path, not by class name alone.
