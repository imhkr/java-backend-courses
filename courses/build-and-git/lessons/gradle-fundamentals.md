# Gradle Fundamentals

You change the shipping fee from 399 cents to 499 cents. The next step should be simple: run the tests that cover the fee, then build something another developer can run. Instead, one teammate tests from the IDE, another runs a shell script, and CI compiles with a different Java installation.

The problem isn't the fee. The repository doesn't say how to turn its source files into a verified application. A new teammate has to guess which command to trust, and a green result on one machine doesn't explain a failure on another.

You give the work names. A *task* is a named unit of build work, such as compiling Java or running tests. The Gradle Wrapper is the set of files you commit so a checkout can start a specific Gradle release without relying on a machine-wide Gradle installation.

Now `./gradlew test` checks that an order of five items costs 499 cents to ship and an order of six ships for free. It compiles what the tests need without starting the application or producing a release archive. When you're ready to package it, you ask for that work separately.

**Gradle is a build tool that turns a project's build declarations and the tasks you request into a plan for producing and verifying outputs.**

## Start With the Work You Need

A Gradle *project* is a unit the build configures. This lesson uses one project called `shipping-quotes`. Two Kotlin files describe it: the *settings script*, `settings.gradle.kts`, names the project and defines the build's structure; the *build script*, `build.gradle.kts`, describes what the project can do. The `.kts` extension means these files use Kotlin. The application itself is Java.

Create `settings.gradle.kts` at the repository root:

```kotlin
rootProject.name = "shipping-quotes"
```

That name matters beyond appearance. The application setup later uses it for the installed directory and launch script. Naming the project explicitly also means checking out the repository into a directory called `shipping-quotes-review` doesn't rename the application.

For this exercise, use Gradle 9.1.0, which supports running Gradle on Java 25. Install a JDK 25, the Java development kit that includes both the runtime and compiler. To create the Wrapper in this new repository, put an installed copy of Gradle 9.1.0 on `PATH` and run these commands from the project root. Replace the example JDK path with the one on your machine.

```bash
export JAVA_HOME=/absolute/path/to/jdk-25
export PATH="$JAVA_HOME/bin:$PATH"

gradle wrapper --gradle-version 9.1.0 --distribution-type bin
./gradlew --version
```

Commit `gradlew`, `gradlew.bat`, `gradle/wrapper/gradle-wrapper.jar`, and `gradle/wrapper/gradle-wrapper.properties`. The scripts start the Wrapper code from the JAR. The properties file points it at the requested Gradle distribution, the archive containing the build tool. The first invocation downloads that distribution if it isn't already available locally. After bootstrapping, use `./gradlew` on Unix-like systems or `gradlew.bat` on Windows; teammates don't need the `gradle` executable you used to generate those files.

```mermaid
flowchart TD
    WRAPPER["Wrapper"] --> GRADLE["Gradle 9.1.0"]
    GRADLE -->|Evaluates during initialization| SETTINGS["Settings script"]
    SETTINGS --> PROJECT["Root project"]
    PROJECT --> SCRIPT["Build script"]
    SCRIPT --> TASKS["Available tasks"]
```

1. The **Wrapper** locates or downloads **Gradle 9.1.0** so the invocation doesn't depend on a global Gradle version.
2. **Gradle 9.1.0** evaluates the **Settings script** during initialization to determine which projects belong to the build.
3. The **Settings script** names the **Root project** `shipping-quotes`; there are no subprojects in this example.
4. The **Root project** gets its behavior from the **Build script** in the same directory.
5. The **Build script** registers **Available tasks**, either directly or through reusable build logic. Registering tasks doesn't mean running them.

This separation answers two different questions: “Which project does this command address?” and “What can that project do?” Keeping those answers separate is useful even for a one-project build. It also gives you an early diagnostic: if `./gradlew --version` fails, investigate the launch script, Java installation, or distribution download before changing the application.

**Key points**
- Commit all four Wrapper files and use the Wrapper for regular builds.
- Settings define the build's project structure; project build scripts define behavior.
- Choosing a Gradle release and choosing a Java installation are separate decisions.

## Build a Java 25 Application

A *plugin* is reusable build logic that adds conventions, tasks, or configuration to a project. Gradle's built-in `application` plugin applies Java support and adds tasks for running the program and packaging it with launch scripts. Use it here rather than writing commands to find source files, invoke the compiler, and construct a runtime classpath. A *classpath* is the set of directories and JAR files Java searches for classes.

Put this in `build.gradle.kts`:

```kotlin
plugins {
    application
}

repositories {
    mavenCentral()
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

application {
    mainClass = "com.example.shipping.ShippingQuotes"
}

dependencies {
    testImplementation(platform("org.junit:junit-bom:6.1.0"))
    testImplementation("org.junit.jupiter:junit-jupiter")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

tasks.test {
    useJUnitPlatform()
}
```

The *toolchain* tells Java-related tasks which Java installation to use. Here, Java 25 is a requirement for their tools, not a request to change the Java executable that started Gradle. Installing JDK 25 and setting `JAVA_HOME` as shown lets you use the same installation for both roles.

A *dependency* is a requirement on code or metadata the build uses, such as a module from a repository, another project's output, or a local JAR. `mavenCentral()` names the repository Gradle can search for this example's dependencies. The JUnit bill of materials, or BOM, supplies compatible JUnit module versions; it isn't a library JAR. `testImplementation` makes Jupiter available to tests, not to the application. `testRuntimeOnly` adds the launcher when tests run, not when their source compiles. `useJUnitPlatform()` tells Gradle how to discover and execute the tests.

Put the application in `src/main/java/com/example/shipping/ShippingQuotes.java`. The Java plugin looks under `src/main/java` for production code and `src/test/java` for test code by convention. The example keeps the fee rule callable without launching a process so the test can exercise the same rule the command-line entry point uses.

```java
package com.example.shipping;

public final class ShippingQuotes {
    private ShippingQuotes() {
    }

    public static int shippingCents(int itemCount) {
        if (itemCount < 1) {
            throw new IllegalArgumentException("Item count must be positive");
        }
        return itemCount >= 6 ? 0 : 499;
    }

    public static void main(String[] arguments) {
        if (arguments.length != 1) {
            throw new IllegalArgumentException("Expected one item count");
        }

        int itemCount = Integer.parseInt(arguments[0]);
        System.out.println(shippingCents(itemCount));
    }
}
```

Put the tests in `src/test/java/com/example/shipping/ShippingQuotesTest.java`. Testing both sides of the threshold catches a change from `>= 6` to `> 6`; testing only an order of ten items would miss it.

```java
package com.example.shipping;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class ShippingQuotesTest {
    @Test
    void chargesForFiveItems() {
        assertEquals(499, ShippingQuotes.shippingCents(5));
    }

    @Test
    void shipsSixItemsForFree() {
        assertEquals(0, ShippingQuotes.shippingCents(6));
    }

    @Test
    void rejectsAnEmptyOrder() {
        assertThrows(IllegalArgumentException.class, () -> ShippingQuotes.shippingCents(0));
    }
}
```

Run these commands individually. `test` verifies the rule, `run` starts the application and passes it one argument, and `build` asks for verification and assembly. For the `run` command, the program itself prints `0`; Gradle can print its own build messages as well.

```bash
./gradlew test
./gradlew run --args='6'
./gradlew build
```

A task *dependency* is a prerequisite relationship between tasks. It isn't the same thing as a library dependency. The following diagram shows selected prerequisite paths for `build`; the arrow points from the prerequisite toward the task that needs it. Resource-processing tasks are omitted.

```mermaid
flowchart TD
    COMPILE["compileJava"] --> CLASSES["classes"]
    CLASSES --> TESTCOMPILE["compileTestJava"]
    TESTCOMPILE --> TESTCLASSES["testClasses"]
    TESTCLASSES --> TEST["test"]
    TEST --> CHECK["check"]
    CHECK --> BUILD["build"]
    ASSEMBLE["assemble"] --> BUILD
```

1. **compileJava** produces the application's compiled classes. **classes** groups that work with the work of preparing the application's resources.
2. **compileTestJava** needs the application's classes on its classpath to compile references such as `ShippingQuotes.shippingCents`.
3. **testClasses** groups **compileTestJava** with test resource processing, so compiled tests and their resources are ready together.
4. **test** needs **testClasses** before a test process can execute the tests.
5. **check** includes **test**, making tests part of the project's verification work.
6. **build** includes both **check**, which verifies the project, and **assemble**, which produces artifacts such as the JAR and application distributions. The diagram doesn't require one branch to finish before the other starts.

If you're changing the fee rule, `test` gives you the answer you need. If you're preparing a handoff, `build` asks for both the checks and the artifacts. `run` is useful for trying the application, but its success is not evidence that `test` ran.

**Key points**
- The `application` plugin provides Java compilation, verification, and application packaging conventions.
- Declare test dependencies separately from application dependencies.
- Pick `test`, `run`, or `build` for the outcome you want, not out of habit.

## Under the Hood

What happens between typing `./gradlew test` and seeing a test result? There are three parts to follow: starting the build process, turning the project's declarations into selected work, and executing that work. The trace below assumes a build that needs to configure the project and actually run the tests.

```mermaid
sequenceDiagram
    participant C as Client
    participant D as Daemon
    participant P as Project
    participant G as Task Graph
    participant W as Test JVM
    C->>D: Request test
    D->>D: Locate and evaluate settings during initialization
    D->>P: Apply build script
    P-->>D: Expose registered tasks
    D->>G: Select test and prerequisites
    G-->>D: Supply task relationships
    D->>D: Compile classes as needed
    D->>W: Start test worker
    W-->>D: Send test events and results
    D-->>C: Return build result
```

1. The **Client** sends the request for `test` to the **Daemon**, the JVM hosting the build. This separates the short-lived command from a process Gradle can reuse.
2. The **Daemon** locates the settings script, then evaluates it during initialization to establish the build's project structure.
3. The **Daemon** applies the build script to the **Project**, where plugin and dependency declarations take effect.
4. The **Project** exposes registered tasks to the **Daemon**. Gradle can find tasks by name without creating every task object.
5. The **Daemon** selects `test` and follows its prerequisites into the **Task Graph**, the set of selected tasks and their dependency relationships.
6. The **Task Graph** supplies the **Daemon** with the relationships needed to tell which tasks must finish before others become eligible.
7. The **Daemon** schedules compilation tasks as needed so the required classes exist before tests start. It can skip work whose existing outputs are still current.
8. The **Daemon** starts a worker process, shown as the **Test JVM**, if the `test` task needs to execute. Test code doesn't run inside the daemon.
9. The **Test JVM** sends test events and results to the **Daemon** so Gradle can record them and mark the task as passed or failed.
10. The **Daemon** returns the build result to the **Client**, which reports it to the shell. A failed test makes this invocation exit with a nonzero status.

### From Shell Script to Project Model

The shell starts Java using `JAVA_HOME` if it's set, or `java` on `PATH` otherwise. The entry point in the Wrapper JAR is `org.gradle.wrapper.GradleWrapperMain`. The Wrapper finds the configured Gradle distribution in local storage or obtains it, then starts Gradle's launcher. It doesn't parse `build.gradle.kts` or know what `test` means.

Gradle's `DaemonClient` normally connects to a compatible idle Gradle daemon or starts one if none is available. Compatibility includes the Gradle release and JVM requirements. Keeping the process alive lets subsequent invocations avoid starting and warming a fresh build JVM every time. It also means the JVM you see serving a build may have started during an earlier command.

During initialization, the settings script configures a `Settings` object, and Gradle creates the root `Project` from the resulting project structure. During project configuration, the build script configures that `Project`. When the `application` plugin applies Java support, Java conventions add tasks for files in the production and test directories. The `dependencies` block records which modules belong to which classpaths. It doesn't compile anything, and declaring a dependency need not download its JAR at that moment. Gradle resolves the relevant classpath when it needs to use it.

### From Registrations to Running Tests

Each `Project` exposes a `TaskContainer`, a collection that Gradle uses to register and look up tasks. A task registered lazily can be represented by a `TaskProvider`, a handle to a task that need not be created yet. Gradle calls creating and configuring that task *realization*. Delaying it matters on larger projects: a request for tests shouldn't have to create and configure every packaging task just to find out whether it needs one.

Gradle takes the command-line task name and follows prerequisites to populate the execution plan, exposed through the `TaskExecutionGraph` API. The relationships determine a partial order: if a test compile reads production classes, those classes must be ready first; work without a dependency between it doesn't acquire one merely because of where you wrote it in the script. Gradle needs this distinction to schedule work without letting consumers read unfinished outputs.

At execution time, tasks of type `JavaCompile` compile the source sets they are responsible for. A *source set* groups sources and resources with their classpaths and outputs; this project has `main` and `test`. Gradle uses the compiler from the Java 25 toolchain. Compiled output goes under `build/classes/java/main` and `build/classes/java/test`. If Gradle determines that prior outputs still match the tracked inputs, a task can be `UP-TO-DATE` without invoking the compiler.

The `test` task has type `org.gradle.api.tasks.testing.Test`. When it executes, Gradle starts a separate test JVM with the test runtime classpath. Inside that worker, Gradle uses the JUnit Platform `Launcher`; the Jupiter test engine discovers and executes the JUnit tests. Separating test execution from the daemon keeps application classes and JVM options for the tests out of the build process. The trade-off is another JVM to start and, while it runs, another process that needs memory.

Gradle collects test results and writes the default HTML report to `build/reports/tests/test/index.html`; machine-readable XML results go under `build/test-results/test`. If `compileTestJava` fails, there is no new test execution to report. An old HTML report can still be on disk, so check the current invocation before interpreting it.

### See It Yourself

```bash
./gradlew test --dry-run
./gradlew test --rerun-tasks --info
./gradlew test --info
```

Use `--dry-run` to see the selected tasks without executing their actions. Then use `--rerun-tasks --info` to see execution even if the project is already built. Look for the test worker starting. Finally, repeat the build without forcing a rerun and without changing the files. Compare the tasks marked `UP-TO-DATE` with the previous invocation. Those tasks remain part of the plan; Gradle simply doesn't need to execute their actions again.

**Key points**
- The Wrapper starts the chosen Gradle distribution; the daemon hosts the build.
- Project configuration registers work; task selection finds the prerequisites for this invocation.
- Compilation and test execution happen after selection, and test code runs in a separate JVM.

## Make Inputs and Outputs Explicit

Suppose release support asks for a text note that says the program prints cents, not dollars. The build needs to write that note and copy it into a handoff directory. This tiny example exposes two mistakes that become expensive when the real work is schema generation, API documentation, or assembling a distribution.

The first mistake is writing the file at the top level of `build.gradle.kts`. Don't add the following snippet to the working build:

```kotlin
val eagerNoteFile = layout.buildDirectory
    .file("reports/shipping-note.txt").get().asFile

eagerNoteFile.parentFile.mkdirs()
eagerNoteFile.writeText("All totals are in cents.\n") // Writes during configuration.
```

The line runs whenever Gradle evaluates that build script, even when you only ask for help. Gradle can't skip the write by deciding that no task needs the note: there is no task to skip. Replace a file write with a network call, and a developer can lose the ability to inspect the build because an unrelated service is down.

Instead, append the following to `build.gradle.kts`. A task *input* is a value or file its action reads. A task *output* is a file or directory it produces. The annotations tell Gradle what to track, while `@TaskAction` identifies the method Gradle calls when the task executes.

```kotlin
abstract class WriteShippingNote : DefaultTask() {
    @get:Input
    abstract val note: Property<String>

    @get:OutputFile
    abstract val outputFile: RegularFileProperty

    @TaskAction
    fun writeNote() {
        val destination = outputFile.get().asFile
        destination.parentFile.mkdirs()
        destination.writeText(note.get() + "\n", Charsets.UTF_8) // Writes at execution.
    }
}

val shippingNotePath = layout.buildDirectory.file("reports/shipping-note.txt")
val writeShippingNote = tasks.register<WriteShippingNote>("writeShippingNote") {
    note.set("All totals are in cents.")
    outputFile.set(shippingNotePath)
}
```

The second mistake is giving the copy task a path without telling Gradle where the file comes from. This version looks reasonable after you've run the writer by hand. On a clean checkout the input may not exist, and on a reused checkout it may be stale. `mustRunAfter` doesn't fix either problem when only the consumer is requested: it orders tasks that are already selected.

```kotlin
tasks.register<Copy>("stageShippingNoteWrong") {
    from(shippingNotePath) // This path does not identify the task that writes it.
    into(layout.buildDirectory.dir("handout"))
    mustRunAfter(writeShippingNote) // Orders selected tasks but selects none.
}
```

Use this version instead. A `Provider` supplies a value on demand. Here `flatMap` gets the producer task's output property without forcing the task to run. The resulting provider carries both the file location and the producer relationship, so Gradle can infer the task dependency.

```kotlin
tasks.register<Copy>("stageShippingNote") {
    from(writeShippingNote.flatMap { noteTask -> noteTask.outputFile }) // Wires the producer.
    into(layout.buildDirectory.dir("handout"))
}
```

```mermaid
flowchart TD
    REQUEST["Request stageShippingNote"] --> INPUT["Copy input provider"]
    INPUT --> WRITER["writeShippingNote"]
    WRITER --> NOTE["Note under build/reports"]
    NOTE --> HANDOUT["Note under build/handout"]
```

1. **Request stageShippingNote** selects the copy task. Gradle examines its **Copy input provider** to learn what the task needs.
2. The **Copy input provider** identifies **writeShippingNote** as the producer, so Gradle selects that task too.
3. **writeShippingNote** declares the **Note under build/reports** as an output. If the input text changed or the output is missing, it writes the file when executed.
4. The **Note under build/reports** becomes the source for the copy. The result is the **Note under build/handout**, ready to hand to someone without asking them to run the writer first.

Try the following with the correct declarations in place. The first command evaluates the build script without requesting either note task. The second shows the producer in the plan even though you only named the consumer. The third writes and copies the note when needed. The fourth lets you inspect Gradle's decisions when you've left both the input and the output unchanged.

```bash
./gradlew help --no-configuration-cache
./gradlew stageShippingNote --dry-run
./gradlew stageShippingNote
./gradlew stageShippingNote --info
```

In CI, these mistakes have different signatures. Configuration-time work makes even unrelated commands slow or fragile. A missing producer dependency can pass on a developer's laptop and fail or package old content on a runner, depending on what was already in `build/`. Keep each job's output directory isolated so separate builds don't read or overwrite each other's working files.

Watch process count as well as task count. The `Test` task can use JVMs in addition to the daemon, and multiple jobs on one runner multiply that cost. If jobs slow down or processes get killed when builds overlap, try `./gradlew test --max-workers=2` as a diagnostic and compare runner memory use. That setting limits Gradle's worker capacity for the invocation; it isn't a machine-wide cap on what other builds or the tests themselves can start.

**Key points**
- Put file writes in task actions, not at the top level of a build script.
- Declare what a task reads and writes so Gradle can decide whether it needs to run.
- Wire a consumer to the producer's output provider; a path or order rule alone doesn't select the producer.

## What Gradle Is NOT

Three common surprises come from treating the task plan, Java installation, and reproducibility as one problem. Diagnose them separately.

```mermaid
flowchart TD
    QUESTION["What needs to change?"] --> WORK["Work performed"]
    QUESTION --> JAVA["Java installation used"]
    QUESTION --> REPEAT["Repeatability"]
    WORK --> TASK["Choose a task"]
    JAVA --> TOOLS["Check launcher and toolchain"]
    REPEAT --> INPUTS["Control build inputs"]
```

1. Start with **What needs to change?** Determine whether the problem is the work performed, the Java installation, or a difference between environments.
2. For **Work performed**, **Choose a task** that requests the result you need and inspect its prerequisites rather than assuming other work is included.
3. For **Java installation used**, **Check launcher and toolchain** separately. Starting Gradle successfully doesn't prove that its compiler or test tasks have the JDK they require.
4. For **Repeatability**, **Control build inputs**. A fixed build-tool release helps, but source, library versions, and machine-dependent inputs can still differ.

### Not a Fixed Lifecycle for Every Command

`build` is a task with prerequisites, not a compulsory route through which every Gradle invocation passes. `run` compiles what it needs to start the application, but the application plugin does not make it run `test` first. If a release process requires verification to pass before packaging begins, run `./gradlew check && ./gradlew assemble`. Use `build` when you need both outcomes without requiring that order.

```bash
./gradlew run --dry-run
./gradlew build --dry-run
```

Compare the two task lists. They share some prerequisites, but only the second one requests the verification and assembly work through `build`. The difference is a feature: you can iterate on the application without paying for release work on every change.

### Not a Java Installer by Default

`JavaLanguageVersion.of(25)` doesn't install Java on your machine. Without a configured way to provision toolchains, the build needs an available JDK that matches the requirement. Nor can a project toolchain setting repair a broken launcher: Gradle has to start before it can read that setting.

```bash
./gradlew --version
./gradlew -q javaToolchains
```

Use the first command to inspect the JVM Gradle launches with and its daemon JVM information. Once Gradle can configure the project, use the second to list the Java installations it detects. A runner can have a working launcher yet still lack the JDK required for compilation.

### Not a Guarantee of Identical Artifacts

The Wrapper pins the Gradle release, and the JUnit BOM supplies version constraints for the JUnit modules used here. Neither makes custom work deterministic. A task that writes the current time, enumerates files in an unspecified order, or reads an undeclared environment variable can produce different output from the same source. Declaring an input makes changes visible to Gradle; it doesn't make the input constant.

For a release that needs identical bytes, control the relevant inputs, including the JDK distribution and patch level if they affect the artifact. Keep machine-specific data out of generated files unless it's part of the output you actually want. Don't start by adding `clean` to every command: deleting the evidence won't tell you which input changed.

**Key points**
- `run` is not a substitute for verification.
- The launcher JVM and the Java toolchain answer different questions.
- Pinning the Wrapper alone doesn't make generated artifacts reproducible.

## Putting It All Together

For this repository, use `test` for feedback on fee changes and `build` for CI verification and packaging. To hand someone a runnable directory, use `installDist`. A *distribution* is the application packaged with what it needs to start, including launch scripts. `installDist` creates that layout under `build/install` rather than installing anything system-wide.

```mermaid
flowchart TD
    CHECKOUT["Clean checkout"] --> VERSION["Wrapper version check"]
    VERSION -->|On success| BUILD["Build and verify"]
    BUILD -->|On success| INSTALL["Install local distribution"]
    INSTALL -->|On success| RUN["Run installed application"]
```

1. A **Clean checkout** contains the Gradle scripts, Wrapper files, Java sources, and tests. It doesn't depend on generated files from another developer's `build/` directory.
2. The **Wrapper version check** confirms that Gradle starts and reports the expected release and JVM information before you troubleshoot project code.
3. **Build and verify** compiles the application, runs its tests, and assembles the artifacts. A wrong fee fails here rather than being discovered during the handoff.
4. **Install local distribution** creates the launch script and library layout you can exercise after the build passes. `installDist` alone isn't a substitute for `build`; this workflow runs verification first.
5. **Run installed application** invokes the generated launch script without asking Gradle to run the Java entry point. This checks that the installed layout starts and accepts the expected argument.

```bash
./gradlew --version &&
    ./gradlew build &&
    ./gradlew installDist &&
    ./build/install/shipping-quotes/bin/shipping-quotes 3
```

The installed application prints `499`. Running the same script with `6` prints `0`. If you also add the shipping-note tasks, request `./gradlew stageShippingNote` when preparing that handoff. Merely registering the task doesn't make it part of `build`, and the shipping note isn't part of the application distribution unless you explicitly wire it in.

That is the habit worth taking into a larger Java backend: name the result you need, make its prerequisites explicit, and inspect the task plan when the build does more or less than you expect. The same approach works whether the output is a test report, a runnable distribution, or a single text file.

**Key points**
- Use `test` for focused feedback and `build` for verification plus assembly.
- Run the installed distribution to check the launch layout, not just the Java code.
- When work is missing, inspect the task relationships before adding more commands.
