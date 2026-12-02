# Tasks, Plugins and the Build Cache

Your Java order service labels each outgoing event with a schema revision. Until now, someone edited a Java constant whenever the revision changed. One release went out with the old constant because the schema and the Java source lived in different files, and nothing in the build connected them.

You move the revision into one file and write a Gradle task to generate the Java constant from it. A task is a named unit of build work. The first implementation compiles, but it declares no outputs, so the second build runs the generator again even though nothing changed. Declaring only the output would introduce a different problem: Gradle could skip the generator after a developer edits the undeclared revision file.

You fix both problems by declaring the task's inputs, the data that determines its result, and its outputs, the files it produces. Now an unchanged checkout can keep the files it already has. A clean checkout can restore them from the build cache, a store of outputs from earlier executions with matching inputs.

A second service needs the same generator. Instead of copying the task wiring, you put it in a plugin: reusable build logic that registers and connects tasks. The two services still choose their own revisions, but they share the rules for turning those revisions into Java.

**A Gradle plugin can register and connect tasks. Declared inputs and outputs let Gradle keep up-to-date results. For a cacheable task, Gradle can also replace missing or stale outputs when caching is enabled and a matching entry is available.**

## Give Gradle the Work, Not Just the Command

Suppose `schema/revision.txt` contains `17`. The generator should write a Java class named `SchemaRevision`, and the service should print `Order event schema revision: 17`. When the file changes to `18`, the next build should pick up `18` without a manual clean. An old class file must never win just because it happens to be on disk.

A task action is the code that does the work when the task runs. Calling `readText()` inside an action makes the generator read a file. It does not tell Gradle to treat that file as an input. Gradle uses the task's declarations to decide whether to run the action, so it needs that information before the action starts.

There are also two different connections to make. First, declare that the generator reads `schema/revision.txt` and writes a directory of Java sources. Second, tell the Java compilation task to consume that directory. A path is not enough: if you give the compiler only a directory name, Gradle does not know which task produces it.

```mermaid
flowchart LR
    Revision["Revision file"] --> Generator["Generate schema revision"]
    Generator --> Sources["Generated Java sources"]
    Sources --> Compiler["Compile Java"]
    Compiler --> Classes["Compiled classes"]
```
1. **Revision file** provides the value `17` to **Generate schema revision**. Declaring the file as an input lets Gradle notice when its contents change.
2. **Generate schema revision** writes **Generated Java sources** to a directory it owns. Declaring that directory makes the result visible to Gradle.
3. **Generated Java sources** feed **Compile Java** through a value that retains its link to the producing task. The compiler must wait for the generator's result.
4. **Compile Java** writes **Compiled classes**. The application uses those classes at runtime; it does not read the revision file itself.

The same declarations support two different shortcuts. An *up-to-date check* compares the current task inputs and outputs with the task's local execution history. If they match, Gradle can leave the outputs where they are. The *build cache* can supply matching outputs even when the local files are missing. You can see the first shortcut with the cache disabled.

**Key points**
- Reading a file inside an action does not declare it as a task input.
- A generated directory has both a filesystem location and a producing task.
- Up-to-date checking keeps existing outputs; the build cache restores missing or outdated outputs.

## Build a Plugin for the Generator

Use a Gradle 9 wrapper release that supports Java 25, such as Gradle 9.1.0, and have a Java 25 JDK installed. The wrapper is the project's `gradlew` script and its supporting files, which select the Gradle distribution. This example assumes those files are already present. No Spring dependencies are needed: the same generator can feed a Spring Boot application's Java compilation.

Keep the application at the root and the reusable build logic in `build-logic`. That directory is an *included build*: it has its own build scripts, but the application can resolve plugins from it. The plugins built there are used by Gradle, not packaged with the service.

```text
orders/
  settings.gradle.kts
  build.gradle.kts
  schema/revision.txt
  src/main/java/com/example/orders/OrderService.java
  build-logic/
    settings.gradle.kts
    build.gradle.kts
    src/main/kotlin/com/example/buildlogic/GenerateSchemaRevision.kt
    src/main/kotlin/com/example/buildlogic/SchemaRevisionPlugin.kt
```

In the root `settings.gradle.kts`, make plugins from `build-logic` available to the application's `plugins` block:

```kotlin
pluginManagement {
    includeBuild("build-logic")
}

rootProject.name = "orders"
```

Set the included build's name in `build-logic/settings.gradle.kts`:

```kotlin
rootProject.name = "build-logic"
```

In `build-logic/build.gradle.kts`, apply `kotlin-dsl`. It configures Kotlin compilation for Gradle build logic and applies `java-gradle-plugin`, which provides access to the Gradle API and creates the metadata that maps your plugin ID to its implementation class.

```kotlin
plugins {
    `kotlin-dsl`
}

repositories {
    gradlePluginPortal()
}

gradlePlugin {
    plugins {
        create("schemaRevision") {
            id = "com.example.schema-revision"
            implementationClass = "com.example.buildlogic.SchemaRevisionPlugin"
        }
    }
}
```

In `GenerateSchemaRevision.kt`, declare the file and directory using Gradle property types. Gradle supplies the implementations of these abstract getters when it creates the task. `@InputFile` tells Gradle to inspect the file, not just compare its name. `@OutputDirectory` identifies the directory to track and, when caching is enabled, store or restore. `@CacheableTask` tells Gradle that this task type is designed for output reuse.

```kotlin
package com.example.buildlogic

import java.nio.charset.StandardCharsets
import java.nio.file.Files
import org.gradle.api.DefaultTask
import org.gradle.api.GradleException
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.file.RegularFileProperty
import org.gradle.api.tasks.CacheableTask
import org.gradle.api.tasks.InputFile
import org.gradle.api.tasks.OutputDirectory
import org.gradle.api.tasks.PathSensitive
import org.gradle.api.tasks.PathSensitivity
import org.gradle.api.tasks.TaskAction

@CacheableTask
abstract class GenerateSchemaRevision : DefaultTask() {
    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val revisionFile: RegularFileProperty

    @get:OutputDirectory
    abstract val sourceDirectory: DirectoryProperty

    @TaskAction
    fun generate() {
        val revisionPath = revisionFile.get().asFile.toPath()
        val revision = Files.readString(revisionPath, StandardCharsets.UTF_8).strip()
        if (!revision.matches(Regex("[1-9][0-9]{0,8}"))) {
            throw GradleException("Expected a positive revision of at most nine digits")
        }

        val packageDirectory = sourceDirectory.get().asFile.toPath()
            .resolve("com/example/orders/generated")
        Files.createDirectories(packageDirectory)
        Files.writeString(
            packageDirectory.resolve("SchemaRevision.java"),
            """
                package com.example.orders.generated;

                public final class SchemaRevision {
                    private SchemaRevision() {}

                    public static final int VALUE = $revision;
                }
            """.trimIndent() + "\n",
            StandardCharsets.UTF_8
        )
    }
}
```

`PathSensitivity.NONE` means the input file's name and location do not affect this task's result; its contents still do. That fits this action because it reads the revision text and always emits the same package and filename. If the generated code incorporated the input filename, ignoring the path would be wrong. For a generator that derives output from a tree of files, relative path sensitivity is often the better choice: it preserves names within the tree without tying the result to a particular checkout directory.

In `SchemaRevisionPlugin.kt`, *register* the generator instead of creating it immediately. Registration returns a `TaskProvider`, a handle Gradle can use without immediately creating and configuring the task object. A `Provider` is a value that can be obtained later. Here, `flatMap` turns the task handle into a provider for its output directory while preserving which task produces that directory.

```kotlin
package com.example.buildlogic

import org.gradle.api.Plugin
import org.gradle.api.Project
import org.gradle.api.tasks.SourceSet
import org.gradle.api.tasks.SourceSetContainer

class SchemaRevisionPlugin : Plugin<Project> {
    override fun apply(project: Project) {
        val revision = project.layout.projectDirectory.file("schema/revision.txt")
        val sources = project.layout.buildDirectory.dir("generated/schema-revision")
        val generator = project.tasks.register(
            "generateSchemaRevision", GenerateSchemaRevision::class.java
        ) {
            revisionFile.set(revision)
            sourceDirectory.set(sources)
        }

        val generatedSources = generator.flatMap { it.sourceDirectory }

        project.pluginManager.withPlugin("java") {
            val sourceSets = project.extensions.getByType(SourceSetContainer::class.java)
            sourceSets.named(SourceSet.MAIN_SOURCE_SET_NAME) {
                java.srcDir(generatedSources)
            }
        }
    }
}
```

A *source set* is a named group of sources and supporting files. The `main` source set contains production code. `withPlugin("java", ...)` wires the directory when the Java plugin is present, regardless of which plugin was applied first. Because the `main` Java sources consume the generator's output provider, `compileJava` gets the producer dependency without a separate `dependsOn` rule.

```mermaid
flowchart TD
    Settings["Plugin management"] --> Logic["Included build"]
    Logic --> Plugin["SchemaRevisionPlugin"]
    Plugin --> Handle["Generator task provider"]
    Handle --> Output["Output directory provider"]
    Plugin --> Main["Main Java source set"]
    Output --> Main
```
1. **Plugin management** makes the **Included build** available when the application requests the plugin ID.
2. The **Included build** supplies **SchemaRevisionPlugin**, the implementation named in the plugin metadata.
3. **SchemaRevisionPlugin** registers the generator and gets a **Generator task provider**. Registration does not write any source files.
4. The **Generator task provider** supplies an **Output directory provider** through `flatMap`, retaining the link to the generator.
5. **SchemaRevisionPlugin** waits for the Java plugin before configuring the **Main Java source set**.
6. The **Output directory provider** is added to the **Main Java source set**, so Java compilation sees both the source directory and the task it must wait for.

In the root `build.gradle.kts`, apply the plugin and select Java 25. The `application` plugin supplies `run` and also applies the Java plugin.

```kotlin
plugins {
    application
    id("com.example.schema-revision")
}

java {
    toolchain {
        languageVersion.set(JavaLanguageVersion.of(25))
    }
}

application {
    mainClass.set("com.example.orders.OrderService")
}
```

Set `schema/revision.txt` to `17`. The application in `OrderService.java` imports the generated class; that class is created by the generator and does not belong under `src/main/java`.

```java
import com.example.orders.generated.SchemaRevision;

public final class OrderService {
    private OrderService() {}

    public static void main(String[] args) {
        System.out.println("Order event schema revision: " + SchemaRevision.VALUE);
    }
}
```

Add `package com.example.orders;` as the first line of `OrderService.java` to match the configured main class. Compile this example through Gradle: `SchemaRevision` is a generated type, so compiling the application source in isolation leaves that type unresolved.

Run `./gradlew run`. The generator provides the source, the Java compiler compiles it with the handwritten source, and the application prints `Order event schema revision: 17`. Change the file to `18` and run the same command; the application should print `Order event schema revision: 18` without a `clean`.

**Key points**
- The task type owns the generation rules; the plugin owns the wiring.
- `register` and `TaskProvider` let Gradle defer creating and configuring the task.
- Pass the output provider to the source set so Gradle can infer the producer dependency.
- Choose path sensitivity based on what the action reads, not on how broadly you want to share cached outputs.

## Under the Hood

When you type `./gradlew compileJava --build-cache`, Gradle must answer two questions in order: *What needs to run before compilation?* and *Can any of that work be reused?* The first answer comes from the configured task graph, the set of selected tasks and their dependencies. The second comes from snapshots, which are Gradle's recorded descriptions of task inputs and outputs, and from the build cache.

```mermaid
sequenceDiagram
    participant CLI as Command
    participant Build as Build setup
    participant Exec as Task executor
    participant Cache as Build cache
    participant Gen as Generator
    CLI->>Build: Request compileJava
    Build->>Build: Resolve generator dependency through source provider
    Build->>Exec: Schedule generator before compiler
    Exec->>Exec: Compare inputs, implementation, and outputs with local history
    alt Generator is up to date
        Exec->>Exec: Keep outputs
    else Generator is not up to date
        opt Build caching is enabled and applicable
            Exec->>Cache: Look up outputs by cache key
            Cache-->>Exec: Return saved outputs or report a miss
        end
        alt Cache hit
            Exec->>Exec: Restore outputs
        else Cache miss or no lookup
            Exec->>Gen: Run task action
            Gen-->>Exec: Return after writing generated sources
            opt Result is cacheable and cache writes are allowed
                Exec->>Cache: Store outputs
            end
        end
    end
    Exec->>Exec: Satisfy compiler dependency after generator succeeds
```
1. **Command** asks **Build setup** for `compileJava`. The request names the compiler task, not the generator.
2. **Build setup** follows the source directory provider already wired into the main Java source set to find the generator dependency.
3. **Build setup** hands the selected work to **Task executor**, which must finish the generator's work before the compiler can consume its sources.
4. **Task executor** checks the current inputs, implementation, and outputs against local history. If the generator is up to date, it keeps the outputs without looking them up in **Build cache**.
5. If the generator is not up to date and build caching is enabled and applicable, **Task executor** looks up saved outputs by cache key. On a hit, it restores them without running the generator action.
6. On a cache miss or when caching does not apply, **Task executor** runs the generator action. After successful execution, it can store eligible outputs in **Build cache** if writes are allowed.
7. Successful completion of the generator task satisfies the compiler's dependency, whether Gradle kept, restored, or regenerated the sources. Compilation has its own reuse decisions.

**Initialization and configuration.** Gradle evaluates `settings.gradle.kts` and discovers the included build. It resolves `com.example.schema-revision` to the implementation supplied by that build. On normal configuration, Gradle calls `Plugin<Project>.apply` with the application `Project`. The plugin calls `TaskContainer.register` and connects the output directory provider to the Java `SourceSet`. At this point, the declaration of how to obtain the directory matters; the directory does not need to exist. The generator does not read `revision.txt` during plugin application.

**Task selection.** Gradle selects `compileJava` and follows its dependencies. Because the compiler consumes the generator's output provider, Gradle includes `generateSchemaRevision` and configures it as needed. The graph records that the generator must complete before the compiler can proceed. Gradle's executor schedules selected work on build threads as dependencies and available workers permit. The two task actions here cannot run together, even if there are idle workers: the compiler needs the generator's result. The generator action itself performs ordinary synchronous file I/O on the thread executing it; it does not start a worker of its own.

**Snapshotting and the local check.** Before the action, Gradle inspects the annotated properties. It fingerprints the input file, producing a compact representation of the parts it tracks, and inspects the output directory. Gradle compares that state with what it recorded for the previous execution, including whether the task implementation changed. If the task qualifies as up to date, Gradle reports `UP-TO-DATE`. Deleting the generated file defeats this shortcut even when `revision.txt` still reads `17`: local history cannot stand in for the file the compiler needs.

**Cache lookup.** When the task is eligible and caching is enabled, Gradle computes a *cache key*: an identifier derived from the task and action implementations, the declared input fingerprints, and the names of the output properties, among other tracked implementation details. The destination's absolute path is not what identifies this result. If a matching entry exists, Gradle unpacks the outputs into the configured directory and reports `FROM-CACHE`. A clean checkout can do this without the original checkout's local task history. A change to the plugin's implementation or its tracked classpath can prevent reuse even if the revision number hasn't changed.

**Execution and recording.** If the generator passes Gradle's task validation and Gradle neither keeps nor restores its outputs, it calls the method annotated with `@TaskAction`. If `revision.txt` is missing, the required `@InputFile` fails validation before the action runs. `GenerateSchemaRevision.generate` reads UTF-8 text, validates the revision, and writes Java source with a fixed layout and encoding. After successful execution, Gradle records the task's state and can store the output in an enabled cache. An invalid revision fails the task rather than publishing a new result. The dependent compilation does not run on the strength of a stale file left from a previous build.

### See It Yourself

Keep `schema/revision.txt` and the build logic unchanged during this experiment. Use the same local cache across the invocations.

```bash
./gradlew clean
./gradlew generateSchemaRevision --build-cache --info
./gradlew generateSchemaRevision --build-cache --info
./gradlew clean
./gradlew generateSchemaRevision --build-cache --info
./gradlew compileJava --dry-run
```

With an empty cache, the first generator invocation has to run its action; if a matching entry already exists, it can restore instead. The immediate repeat should show `UP-TO-DATE`. After `clean` removes the project outputs, the next invocation should show `FROM-CACHE` if the first result is available. In the dry run, inspect the ordering of `generateSchemaRevision` and `compileJava`. A dry run shows which work Gradle selected, not whether an actual invocation would execute or restore a task.

**Key points**
- The dependency graph decides what work is required; task state decides how each result is obtained.
- Local history and the build cache answer different questions.
- A cache hit writes outputs without calling the task action.
- A task can wait on its producer even when the producer never executes its action.

## Keep Cached Results Correct Under Load

The most expensive cache bug isn't a miss. It's a hit that returns the wrong result. Consider replacing `revision.txt` with a CI environment variable. If the action reads the variable directly and the task doesn't declare it, Gradle can keep yesterday's generated file on a reused workspace. A fresh workspace can also restore that stale result if it uses an entry created with the same declared inputs.

Here is the wrong shape for that alternative generator. The output is declared, but the revision is hidden from Gradle. Leave this task out of the working plugin; the example isolates the faulty declaration.

```kotlin
tasks.register("generateFromHiddenEnvironment") {
    val destination = layout.buildDirectory.file("revision-example/wrong.txt")
    outputs.file(destination)

    doLast {
        val revision = System.getenv("SCHEMA_REVISION") ?: "17" // Undeclared input
        destination.get().asFile.apply {
            parentFile.mkdirs()
            writeText("$revision\n", Charsets.UTF_8)
        }
    }
}
```

That task can be incorrectly `UP-TO-DATE` even though it has not opted into build caching. For a cacheable task, the same mistake can also produce a wrong cache hit. The following small example fixes the input declaration. For a real Java source generator, model the revision as an `@Input` property on the typed task and have its action read that property.

```kotlin
val schemaRevision = providers.environmentVariable("SCHEMA_REVISION").orElse("17")

tasks.register("generateFromDeclaredEnvironment") {
    val destination = layout.buildDirectory.file("revision-example/right.txt")
    inputs.property("schemaRevision", schemaRevision) // Track the value used in the output
    outputs.file(destination)

    doLast {
        destination.get().asFile.apply {
            parentFile.mkdirs()
            writeText("${schemaRevision.get()}\n", Charsets.UTF_8)
        }
    }
}
```

Do not put secrets into generated output just because the task declares them correctly. A cache entry contains the output files; anyone allowed to restore that entry can receive those files. Keep secrets out of both the generator's revision input and its output.

Another common failure is sharing an output directory. If two generators both declare `build/generated` as their output, neither has a directory it can safely treat as its complete result. Give each task a separate subdirectory such as `build/generated/schema-revision`. When a generator emits a variable set of files, make it remove obsolete files from its own directory during execution. Otherwise a removed schema can leave an old Java type that still compiles.

```mermaid
flowchart TD
    Action["Generator action"] --> Declared{"All output-affecting inputs declared?"}
    Declared -->|No| Fix["Declare the missing inputs"]
    Declared -->|Yes| Repeatable{"Same inputs produce the same files?"}
    Repeatable -->|No| Redesign["Make output repeatable or disable unsafe reuse"]
    Repeatable -->|Yes| Owned{"Exclusive output directory?"}
    Owned -->|No| Split["Separate the task outputs"]
    Owned -->|Yes| Measure["Measure cache reuse"]
```
1. Start with **Generator action** and ask **All output-affecting inputs declared?** Inspect every file, environment value, and setting that can change what it writes.
2. If **No**, **Declare the missing inputs**. If **Yes**, ask **Same inputs produce the same files?** Declarations alone do not guarantee repeatable output.
3. If **No**, **Make output repeatable or disable unsafe reuse**. For example, replace a live timestamp with a stable, declared release timestamp. If the task must instead read the current clock every time it is requested, disable both build-cache reuse and up-to-date skipping. If **Yes**, ask **Exclusive output directory?** so the task can manage its own result without affecting anyone else's.
4. If **No**, **Separate the task outputs** and wire each consumer to the appropriate provider. If **Yes**, **Measure cache reuse** before paying to share these outputs over the network.

A remote build cache is a cache service that multiple machines can read from or write to. Use it where restore time is likely to beat execution time. This generator writes one small file; restoring it over a network can cost more than running it. Generators that parse many schemas may be better candidates, but large output archives can turn a cold CI fleet into a burst of network and disk work. Compare cold runs with cache hits, including download and extraction, rather than counting hits as savings.

Decide who can publish cache entries before sharing a cache. A job that compiles and uploads an output can influence what another job later runs. A useful default is to let trusted CI jobs publish to the shared cache and keep untrusted pull request jobs away from its write credentials. If the included build changes and hits fall, investigate that implementation change before broadening cache permissions or weakening input declarations.

**Key points**
- Hidden inputs can cause incorrect local skips as well as incorrect cache hits.
- Repeatable output and exclusive directories matter as much as the cache annotation.
- A remote hit still costs network transfer, unpacking, and disk writes.
- Treat shared cache write access as permission to supply build outputs to other jobs.

## What Tasks, Plugins and the Build Cache Are NOT

```mermaid
flowchart LR
    Need["Build need"] -->|Run work| Task["Task"]
    Need -->|Share build rules| Plugin["Plugin"]
    Need -->|Restore prior results| Cache["Build cache"]
```
1. Start at **Build need**. Choose the mechanism by the problem you're solving, not by how long the build currently takes.
2. Choose **Task** to **Run work** such as transforming a revision file into Java source.
3. Choose **Plugin** to **Share build rules** such as the standard revision file location and the source set connection.
4. Choose **Build cache** to **Restore prior results** when a task's declared work matches an earlier execution.

### A Task Is Not a Place for Unconditional Setup

Code in the body of `build.gradle.kts`, or directly in `Plugin.apply`, runs while Gradle configures the project. Do not write generated Java there. That makes a command that only inspects the build capable of modifying the source tree, and the write is outside the task action Gradle can skip or restore. Configure paths and providers there; do the filesystem work in the action.

### A Plugin Is Not a Dependency Between Tasks

Applying the generator plugin makes its build rules available. It does not mean every command runs `generateSchemaRevision`. Nor does forcing the generator to run first tell `compileJava` where to find the sources. Passing the output provider does both jobs: it supplies the location and lets Gradle infer the dependency. Use an explicit `dependsOn` when one task truly requires another to run but there is no output to pass, not as a substitute for modeling generated files.

### The Build Cache Is Not the Configuration Cache

The *configuration cache* saves the configured build state needed to execute a request so Gradle can skip configuration on a compatible later invocation. The build cache saves task outputs so Gradle can skip task actions. You can reuse configuration and still execute a task because its input file changed. Conversely, you can configure everything from scratch and still restore the task's output.

```bash
./gradlew generateSchemaRevision --configuration-cache --no-build-cache
./gradlew generateSchemaRevision --configuration-cache --no-build-cache
```

These commands isolate configuration reuse from output restoration. On a compatible repeat, Gradle can reuse the configuration entry. The generator can independently be `UP-TO-DATE` because its files and local history still match. Neither invocation can restore the generator's output from the build cache, because both explicitly disable it.

**Key points**
- Configure the work in the build script or plugin; execute it in a task action.
- Applying a plugin and connecting a producer to a consumer are separate operations.
- The configuration cache reuses configured build state; the build cache reuses task outputs.

## Putting It All Together

Start by building and running with revision `17`. Test an unchanged repeat and a rebuild after deleting outputs separately, then change the revision and verify that the new value reaches the application. Skipping generation and keeping stale Java after a revision change is a correctness bug; regenerating unnecessarily with unchanged inputs costs time. Finally, try an invalid revision to verify that the failure blocks dependent compilation.

```mermaid
flowchart LR
    Build["Build with revision 17"] --> Repeat["Repeat unchanged"]
    Repeat --> Clean["Clean and rebuild"]
    Clean --> Edit["Change revision to 18"]
    Edit --> Reject["Try an invalid revision"]
```
1. **Build with revision 17** checks that the generated source reaches `compileJava` and the application prints `17`.
2. **Repeat unchanged** checks that Gradle can leave the existing generated source in place without running the action again.
3. **Clean and rebuild** checks that the generator can restore a saved result after local outputs are removed, provided a matching cache entry exists.
4. **Change revision to 18** checks that the input change defeats reuse of the `17` result. Gradle can execute the action or restore a previously stored result for `18`; either way, the application must print `18`.
5. **Try an invalid revision** checks that validation fails the generator and prevents dependent compilation. Restore `17` or `18` after the test.

For a disposable checkout with `schema/revision.txt` initially set to `17`, run:

```bash
./gradlew run --build-cache
./gradlew run --build-cache
./gradlew clean
./gradlew run --build-cache
printf '18\n' > schema/revision.txt
./gradlew run --build-cache
printf '0\n' > schema/revision.txt
./gradlew compileJava --build-cache
printf '18\n' > schema/revision.txt
```

Watch the result for `generateSchemaRevision`, not just the final build status. `run` starts the application even when the sources and classes can be reused. A repeat run that prints the right value proves the application sees the right result; the generator's task status tells you whether Gradle executed, kept, or restored that result.

Keep the design when another service adopts it: give the plugin a stable contract for inputs and outputs, and let each service provide its own revision. If only one service needs a small generator, a typed task may be all you need. Add a reusable plugin when shared rules are worth maintaining in one place, and add a shared cache when measurement shows restore time beats doing the work again.

**Key points**
- Verify changed inputs, unchanged inputs, missing outputs, and invalid inputs independently.
- Read the generator's task status to tell execution apart from reuse.
- Share the task wiring when projects need the same rules; share cached outputs when doing so saves time.
