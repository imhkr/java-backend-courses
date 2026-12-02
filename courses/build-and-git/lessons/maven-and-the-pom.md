# Maven and the POM

Your shipping quote starts as one Java file. It prints a 500-cent shipping fee for a cart worth 4,200 cents. You compile it, run it, and send a teammate the commands. The next day, they add free shipping at 5,000 cents and write a test for the boundary.

Now someone needs a JAR, an archive that holds compiled Java classes and related files. Your commands still run the original program, but they say nothing about how to run the new test, which Java version to compile for, or what to name the JAR. Two people can start with the same source and take different steps to produce a file they both call “the build.”

You put those decisions in `pom.xml`. The file names the project, declares the test library, sets Java 25 as the compilation target, and says the project produces a JAR. You also commit a launcher so a teammate can build with the same version of Maven without installing it separately.

From a fresh checkout, your teammate runs `./mvnw clean verify`. Maven clears the previous build output, compiles the code, runs the tests, and packages the JAR. If the boundary test fails, the command fails instead of handing the team a new package to ship.

**Maven is a Java build tool that uses a Project Object Model (POM), written in `pom.xml`, to identify a project and describe how to build, test, and package it.**

## Give the Build an Identity

Before deciding how to compile the code, decide what to call the result. Maven calls a build file you can store or share, such as a JAR, an *artifact*. A *repository* is a directory or service that stores artifacts so other builds can find them. Maven needs a name specific enough that another project can ask for your JAR without knowing your machine or checkout path.

```mermaid
flowchart TD
    Group["groupId com.example.shipping"] --> Identity["Project coordinates"]
    Artifact["artifactId shipping-quote"] --> Identity
    Version["version 0.1.0-SNAPSHOT"] --> Identity
    Identity --> Jar["Main JAR"]
    Packaging["packaging jar"] --> Jar
```

1. `groupId com.example.shipping` identifies the family the project belongs to. It contributes the first part of `Project coordinates`.
2. `artifactId shipping-quote` names this project within that family. It contributes the second part of `Project coordinates`.
3. `version 0.1.0-SNAPSHOT` identifies the development line of this build. It contributes the third part of `Project coordinates`.
4. `Project coordinates` identify the project that publishes the `Main JAR`. The artifact ID and version appear in its default local filename; the group ID helps locate it in a repository.
5. `packaging jar` tells Maven that the `Main JAR` is an ordinary Java archive and selects the default build steps used to produce it.

Taken together, the three fields are *coordinates*: `com.example.shipping:shipping-quote:0.1.0-SNAPSHOT`. Teams commonly start the group ID with a domain they control, written in reverse order. Your Java package can have the same name as the group ID, as it does here, but Maven does not require that. Changing the group ID changes the project's Maven identity; it does not rewrite any `package` declarations.

A version ending in `-SNAPSHOT` is a moving development version. If you publish builds to a repository configured to serve snapshots, a consumer can ask for `0.1.0-SNAPSHOT` and pick up a newer build without editing its own POM. That is convenient while two projects develop together, but the same request can produce different bytes on different days. Changing the string to `0.1.0` gives the project a *release version*: consumers expect it to identify one published build. Whether someone can overwrite it is a repository policy, not a guarantee provided by the version string.

`packaging` answers a different question: what kind of project is this, and which build tasks should Maven schedule by default? Omit it and Maven defaults to `jar`. Use `pom` for a project whose main artifact is the POM itself, rather than a JAR of compiled classes. In the shipping project, write `jar` explicitly so a reader sees what `package` is expected to produce.

There is one more version in the file: `<modelVersion>4.0.0</modelVersion>`. It selects the POM model format. It is not the Maven executable version, the Java version, or the shipping project's version. Upgrading any of those is not a reason to change it.

**Key points**
- `groupId:artifactId:version` identifies a Maven project; `packaging` selects its default build behavior.
- A snapshot coordinate can resolve to newer bytes; a published release coordinate should stay fixed.
- `<modelVersion>` describes the POM format, not the project or the Maven executable.

## Create and Build the Project

Start with a Java Development Kit, or JDK. It supplies the `java` launcher and the `javac` compiler. The examples use JDK 25 and pin Maven to 3.9.11, a specific Maven 3.9 release. The pin is a team choice, not a requirement to use that exact release for every project.

```mermaid
flowchart TD
    Installed["Installed Maven"] --> Archetype["Quickstart archetype"]
    Archetype --> Files["Project files"]
    Files --> Setup["Wrapper setup"]
    Setup --> Build["Team build"]
```

1. `Installed Maven` runs the one-time generator for the `Quickstart archetype`.
2. The `Quickstart archetype` fills a template with your project name and coordinates and writes the `Project files`.
3. In `Project files`, you replace the sample code and POM, then run `Wrapper setup` to add the project-local Maven launcher.
4. Once `Wrapper setup` is committed, the `Team build` starts from the checked-in launcher instead of depending on whichever Maven a teammate installed.

### Install the tools once

On macOS or Linux, install JDK 25 and extract the Apache Maven **binary** distribution. If you put them in the example directories below, add both `bin` directories to your shell's `PATH`, the list of directories it searches for commands. Set `JAVA_HOME` to the JDK directory, not to `bin` or to the `java` executable.

```bash
export JAVA_HOME="$HOME/tools/jdk-25"
export PATH="$JAVA_HOME/bin:$HOME/tools/apache-maven-3.9.11/bin:$PATH"

java -version
javac -version
mvn -v
```

On Windows, set `JAVA_HOME` to the corresponding JDK directory and add the JDK and Maven `bin` directories to `Path`. In either case, check `mvn -v` even if `java -version` looks right. It reports the Java runtime Maven actually started with, which is the useful fact when you have more than one JDK installed.

### Generate a starting layout

An *archetype* is a project template. A Maven *plugin* supplies build tasks, and a *goal* is one named task within a plugin. Here you invoke the Archetype Plugin's `generate` goal directly. The command names both the generator version and the template version; they are different things.

Run it from the directory that should contain `shipping-quote`:

```bash
mvn org.apache.maven.plugins:maven-archetype-plugin:3.4.1:generate \
  -B \
  -DarchetypeGroupId=org.apache.maven.archetypes \
  -DarchetypeArtifactId=maven-archetype-quickstart \
  -DarchetypeVersion=1.5 \
  -DgroupId=com.example.shipping \
  -DartifactId=shipping-quote \
  -Dversion=0.1.0-SNAPSHOT \
  -Dpackage=com.example.shipping \
  -DinteractiveMode=false

cd shipping-quote
```

The quickstart creates `pom.xml`, a main source tree under `src/main/java`, and a test source tree under `src/test/java`. Treat the generated files as editable starting points, not as files that Maven regenerates on each build. For three files in an existing repository, writing them yourself may be faster than finding and reviewing a template.

### Write the POM and the two Java files

Replace the generated `pom.xml` with this one. A *dependency* is a library the project needs; a plugin is a tool Maven runs to build the project. JUnit is a test dependency. The Compiler Plugin and Surefire, which runs the tests, are build plugins. They belong in different parts of the file.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>

  <groupId>com.example.shipping</groupId>
  <artifactId>shipping-quote</artifactId>
  <version>0.1.0-SNAPSHOT</version>
  <packaging>jar</packaging>

  <properties>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    <maven.compiler.release>25</maven.compiler.release>
  </properties>

  <dependencies>
    <dependency>
      <groupId>org.junit.jupiter</groupId>
      <artifactId>junit-jupiter</artifactId>
      <version>6.1.0</version>
      <scope>test</scope>
    </dependency>
  </dependencies>

  <build>
    <plugins>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-clean-plugin</artifactId>
        <version>3.4.1</version>
      </plugin>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-resources-plugin</artifactId>
        <version>3.3.1</version>
      </plugin>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-compiler-plugin</artifactId>
        <version>3.14.1</version>
      </plugin>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-surefire-plugin</artifactId>
        <version>3.5.4</version>
      </plugin>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-jar-plugin</artifactId>
        <version>3.4.2</version>
      </plugin>
    </plugins>
  </build>
</project>
```

`maven.compiler.release` asks the compiler to target Java 25, including the Java API available to the code at compile time. It does not download a JDK. The dependency's `test` *scope* limits where the library is available: JUnit is available when compiling and running tests, not when compiling the application. The explicit plugin versions keep the build from changing those tools merely because someone starts it with another Maven installation.

Replace `src/main/java/com/example/shipping/App.java` with the application:

```java
package com.example.shipping;

public final class App {

    private App() {
    }

    public static void main(String[] args) {
        System.out.println("Shipping: " + shippingCents(4_200) + " cents");
    }

    static int shippingCents(int subtotalCents) {
        return subtotalCents >= 5_000 ? 0 : 500;
    }
}
```

Replace `src/test/java/com/example/shipping/AppTest.java` with two checks on the threshold:

```java
package com.example.shipping;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class AppTest {

    @Test
    void chargesShippingBelowTheThreshold() {
        assertEquals(500, App.shippingCents(4_999));
    }

    @Test
    void shipsFreeAtTheThreshold() {
        assertEquals(0, App.shippingCents(5_000));
    }
}
```

### Give the team a Maven launcher

The *Maven Wrapper* is a set of checked-in launch scripts and configuration. It selects the Maven distribution for this project and downloads it when it is missing locally. Generate the wrapper once with your installed Maven:

```bash
mvn org.apache.maven.plugins:maven-wrapper-plugin:3.3.2:wrapper \
  -Dmaven=3.9.11 \
  -Dtype=only-script

./mvnw -v
```

Commit `mvnw`, `mvnw.cmd`, and `.mvn/wrapper/maven-wrapper.properties`, preserving the executable bit on `mvnw`. The `only-script` form does not need a wrapper JAR in the repository. Run `./mvnw` on macOS or Linux and `.\mvnw.cmd` in Windows PowerShell. Teammates still need a JDK and access to the distribution on the first uncached run, but they do not need a separate Maven installation.

**Key points**
- An archetype copies a starting project once; the generated files are yours to edit.
- Dependencies are libraries the project uses; plugins are tools Maven runs.
- Commit the wrapper and check `./mvnw -v` to see both the Maven and Java versions in use.

## Under the Hood

When you run `./mvnw package`, you are not asking Maven to execute a function called `package` in your POM. You are asking it to run the default *lifecycle*, an ordered series of build stages, up to the `package` *phase*, one named stage in that series. Maven has to build a model of the project before it can decide what those stages do.

```mermaid
sequenceDiagram
    participant Dev as Developer
    participant CLI as CLI
    participant Core as Core
    participant Project as Project builder
    participant Model as Model builder
    participant Run as Runner
    Dev->>CLI: Launch via ./mvnw package
    CLI->>Core: Submit build request
    Core->>Project: Load the project
    Project->>Model: Build the effective model
    Model-->>Project: Return ModelBuildingResult
    Project-->>Core: Return project build result containing MavenProject
    Core->>Run: Execute through package
    Run->>Run: Plan and run plugin goals
    Run-->>Core: Report build outcome
    Core-->>CLI: Return execution result
    CLI-->>Dev: Exit with status
```

1. `Developer` runs `./mvnw package`. The wrapper selects the configured Maven distribution and starts the Java process that runs `CLI`.
2. `CLI` turns the arguments and Maven settings into a build request and submits it to `Core`. The requested phase is `package`.
3. `Core` asks `Project builder` to load the project. The project builder calls `Model builder`, which returns a `ModelBuildingResult` containing the effective model.
4. `Project builder` assembles a `MavenProject` from that effective model and supplies it to `Core` in the project build result. Packaging and plugin configuration in the assembled project help determine the execution plan.
5. `Core` asks `Runner` to execute the default lifecycle through `package`, using the assembled project.
6. `Runner` determines the ordered plugin goals and invokes them. They compile the main classes, compile the tests, run the tests, and build the archive.
7. `Runner` reports the build outcome to `Core`. If the test goal fails, the runner does not advance this build to the JAR goal.
8. `Core` returns the execution result to `CLI`, including any build failures.
9. `CLI` exits with a process status that tells `Developer` whether the command succeeded. A build script uses that same status to decide whether to continue.

### Startup: turn XML into an effective project

In Maven 3.9, `org.apache.maven.cli.MavenCli` prepares a `MavenExecutionRequest` and calls the Maven core. `org.apache.maven.DefaultMaven` sets up a build session, which holds the request, results, and repository access for this invocation. The session is new each time you run the command, even when the wrapper and every required artifact are already cached.

During project loading, `org.apache.maven.project.DefaultProjectBuilder` uses the model builder to construct a `MavenProject`. The model builder reads the POM into a structured `Model` object, applies inheritance, and substitutes property references. Even without an explicit parent in your file, Maven supplies built-in defaults from the *Super POM*, its base project model. The combined result is the *effective POM*. This is why your file doesn't need a line telling Maven to look under `src/main/java`, and why reading only the checked-in XML can miss a value used by the build.

The Maven core also supplies the standard phase-to-goal bindings for `jar` packaging. A *binding* says that a goal runs at a given phase. For example, the JAR Plugin's `jar` goal is bound to `package` for this project. Listing the plugin under `<build><plugins>` pins its version; that listing alone is not what schedules it. Installing a plugin declaration for an unrelated task does not automatically make the task run.

### Execution: turn the plan into files

`org.apache.maven.lifecycle.internal.LifecycleStarter` starts lifecycle execution. `DefaultLifecycleExecutionPlanCalculator` calculates the work for the requested phases. An individual planned goal invocation is represented by a `MojoExecution`; a *Mojo* is a plugin goal implementation; a Java Mojo implements Maven's `org.apache.maven.plugin.Mojo` interface. `DefaultBuildPluginManager` executes goal implementations. Maven can set up a separate class loader for a plugin so the libraries the plugin needs are not automatically added to the application's classpath, the set of places Java searches for classes.

In this project, the Resources Plugin copies files from the standard resource directories if they exist. The Compiler Plugin's `compile` goal writes main classes under `target/classes`. Its `testCompile` goal writes test classes under `target/test-classes`, with the main classes and JUnit available for test compilation. Surefire's `test` goal then uses the JUnit Platform to run the tests. For this ordinary single-project build, Maven schedules the goals in order; Surefire normally starts a separate Java process for the tests rather than running them inside Maven's own process.

Only after the test goal succeeds does the JAR Plugin package the main output into `target/shipping-quote-0.1.0-SNAPSHOT.jar`. It does not include `target/test-classes` or copy the JUnit JAR into the archive. This separation matters: a library's presence during test execution does not mean it will be present when someone runs the application.

Before a goal can use a plugin or a library, Maven needs the corresponding artifacts. The *local repository*, normally `~/.m2/repository`, caches artifacts downloaded from remote repositories and can also hold artifacts installed by local builds. It is separate from `target`, the project's build output directory. The `clean` in `./mvnw clean verify` runs a separate lifecycle that removes the project's previous output. It does not empty the local repository or discard the cached Maven distribution. `verify` goes through `package` and any verification goals configured after it; the phase name alone does not add integration tests.

### See It Yourself

Run these commands from the project directory. The first build creates `target`, and the next command writes the effective POM there for inspection.

```bash
./mvnw -X package
./mvnw help:effective-pom -Doutput=target/effective-pom.xml
jar --list --file target/shipping-quote-0.1.0-SNAPSHOT.jar
```

In the debug log, look for the Compiler, Surefire, and JAR goals in that order. In the effective POM, search for `sourceDirectory` and the build plugins to see what Maven assembled. The archive listing contains `com/example/shipping/App.class`, not `AppTest.class`. You can also temporarily change `>=` to `>` in `App.java` and run `./mvnw clean package`. The test at exactly 5,000 cents now fails, and that clean build does not produce a new JAR. Restore `>=` before continuing.

**Key points**
- Maven builds the effective project model before it calculates the execution plan.
- A phase is a stage; a bound plugin goal does work at that stage.
- The normal `jar` build tests before packaging, and a failing test stops the build.
- `clean` removes project output, not downloaded dependencies or Maven itself.

## What Breaks on a Team

A build that works on one laptop can fail in continuous integration, or CI, where automated jobs build project checkouts. A laptop usually has cached plugins and libraries from earlier builds. A new CI worker may need to download the Maven distribution before Maven starts and fetch additional artifacts as the build proceeds.

```mermaid
flowchart TD
    CI["CI job"] --> Need["Wrapper or Maven needs an input"]
    Need --> Check{"Remote access needed for this input?"}
    Check -->|No| Local["Use local input"]
    Check -->|Yes| Remote["Check repository or download input"]
    Remote -->|Required input unavailable| Stop["Fail at the current step"]
    Remote -->|Usable input available| Continue["Continue startup or build"]
    Local --> Continue
```

1. `CI job` starts the wrapper. The wrapper needs the Maven distribution; Maven then resolves build inputs as needed.
2. On `No`, `Use local input` supplies that input without a remote request.
3. On `Yes`, `Check repository or download input` contacts the distribution host or an artifact repository. A snapshot update policy can trigger a remote check even when a local copy exists.
4. If a required input cannot be obtained and there is no usable local copy, `Fail at the current step`. A wrapper download failure prevents Maven from starting; a packaging plugin dependency can fail to resolve after tests have run.
5. As each input becomes available, `Continue startup or build` resumes the step that needed it, whether the input came from a cache or a download.

When many jobs start with empty caches, they can all request the same files at once. The symptom may be a download timeout rather than slow Java compilation. Cache the wrapper distribution and Maven's local repository in CI where your infrastructure allows it. Keep those caches separate from `target`, and verify that a cold build still works. A warm cache can hide missing repository access until the next new worker starts.

A snapshot is a different kind of moving input. If shipping later consumes a shared `pricing-rules` snapshot, a teammate's warm cache and a new worker can resolve different builds under the same version. Maven checks for snapshot updates according to repository policy; it does not fetch a fresh copy on every command. Use an update check when investigating that difference, not as a substitute for choosing a release version for a release build.

```bash
./mvnw -U verify  # Ask Maven to check for updated snapshots.
```

The reverse mistake is treating a release number as a label you can reuse. Suppose `0.1.0` is already published and you change the free-shipping threshold. Publishing new bytes under `0.1.0` leaves some consumers with the old rule and others with the new rule. Use a new development version while making the change, then publish it under a new release version. A Git tag can record which source produced that release, but Maven does not create or enforce that association from `<version>`.

There is also a shortcut that looks harmless until a CI job copies it. `-DskipTests` tells Surefire not to execute the tests; it does not normally skip compiling them. A JAR from that command is useful for a narrowly scoped local experiment, not as proof the change passed the team's checks.

```bash
# Wrong for a release check: packages without running the tests.
./mvnw -DskipTests package
```

```bash
# Right for this project's release check: rebuild and run the tests.
./mvnw clean verify
```

Gate any handoff on the command's exit status, not on the presence of a JAR. Without `clean`, a failed run can leave a previous JAR on disk. With or without `clean`, a script that ignores the failure status can still report misleading success.

**Key points**
- A cold CI worker needs access to the Maven distribution, plugins, and dependencies.
- Snapshot freshness depends on repository policy and cached state; do not overwrite published releases.
- A JAR on disk does not prove the current build passed; check the command's exit status.

## What Maven Is NOT

```mermaid
flowchart TD
    Jdk["Java 25 JDK"] --> Build["Maven build"]
    Pom["Project POM"] --> Build
    Cache["Repository cache"] --> Build
    Build --> Jar["Application JAR"]
    Jar --> Launch["Java launcher"]
```

1. `Java 25 JDK` supplies the runtime and compiler used by `Maven build`. The build cannot get either one from the Java release setting alone.
2. `Project POM` tells `Maven build` what project to build and which inputs and settings it declares.
3. `Repository cache` supplies locally available plugins and libraries to `Maven build`. It is not a record that fixes every input for all future builds.
4. `Maven build` produces `Application JAR` after the configured build steps succeed.
5. `Java launcher` consumes `Application JAR` when you run the program. That is a separate action from building the archive.

### A JDK installer

The wrapper pins Maven, not Java. This POM targets Java 25, so its compiler needs a JDK that supports that release. Pointing an older JDK at the same POM does not make it a Java 25 compiler. If a teammate reports that release 25 is unsupported, compare `./mvnw -v` first. Changing the POM to match one machine's older JDK would change the project's build contract rather than fix that machine.

### An application launcher

`package` creates an archive. This POM does not add a `Main-Class` entry to the JAR's *manifest*, the archive's metadata file. The following command asks Java to find the entry point from that missing metadata:

```bash
# Wrong for this JAR: no Main-Class is configured.
java -jar target/shipping-quote-0.1.0-SNAPSHOT.jar
```

Instead, put the JAR on the classpath and name the entry class yourself. This works here because the application's main code needs only the JDK. For an application with runtime dependencies, Java would also need access to those libraries.

```bash
# Right for this JAR: name the entry class explicitly.
java -cp target/shipping-quote-0.1.0-SNAPSHOT.jar com.example.shipping.App
```

### A lockfile generator by default

A *lockfile* records the exact resolved inputs a build is meant to reuse. The POM declares the project's inputs and settings; it is not, by default, a lockfile for every file consumed by the build. The effective POM shows the merged project configuration, not a complete inventory of artifact bytes, and the wrapper fixes the Maven distribution version, not everything that distribution will download. Pinning plugin and dependency versions helps, but it does not make a moving snapshot fixed or guarantee byte-for-byte identical JARs.

**Key points**
- The wrapper supplies Maven; your build environment supplies the JDK.
- A plain JAR is not necessarily executable with `java -jar`.
- The POM, effective POM, and wrapper pin answer different questions; none is a complete lockfile.

## Putting It All Together

The handoff is now concrete. A teammate needs the repository, JDK 25, and access to the required downloads. They don't need your shell history or a copy of your JAR. They can check the launcher, build from source, and run the artifact that their own build produced.

```mermaid
flowchart TD
    Checkout["Fresh checkout"] --> Version["Check Maven and Java"]
    Version --> Verify["Run clean verify"]
    Verify --> Result{"Build passed?"}
    Result -->|Yes| Run["Run the new JAR"]
    Result -->|No| Fix["Inspect the first failure"]
```

1. `Fresh checkout` supplies the POM, sources, tests, and wrapper files so the instructions travel with the code.
2. `Check Maven and Java` confirms that the wrapper selected the pinned Maven distribution and Maven is running on the expected JDK. Fix a mismatch before proceeding.
3. `Run clean verify` removes stale project output, builds the application, and runs its checks.
4. `Build passed?` depends on the process status, not on whether a filename happens to exist under `target`.
5. On `Yes`, `Run the new JAR` checks that the freshly built archive contains the Java entry class and can run it.
6. On `No`, `Inspect the first failure` instead of running an old JAR. The first failing step tells you whether to investigate a download, compilation, a test, or packaging.

```bash
./mvnw -v
```

After confirming that Maven reports 3.9.11 and Java 25, run:

```bash
./mvnw clean verify && \
  java -cp target/shipping-quote-0.1.0-SNAPSHOT.jar com.example.shipping.App
```

The `&&` starts Java only if Maven succeeds. The program prints `Shipping: 500 cents`. That checks one path through the packaged application. The two automated tests check a different question: does the shipping fee change at exactly 5,000 cents? Both checks have a place, but the printed quote is not a replacement for the boundary tests.

When a build surprises you, start with the smallest question that separates the likely causes. Wrong compiler version? Check `./mvnw -v`. Unexpected build settings? Inspect the effective POM. Missing class? List the JAR before changing the packaging. Those checks distinguish the tool running the build, the rules it applied, and the file it produced.

**Key points**
- Use the checked-in wrapper from a fresh checkout to verify the team's build instructions.
- Check the tool versions, the effective configuration, and the built artifact separately.
- Run or publish the new artifact only after the build succeeds.
