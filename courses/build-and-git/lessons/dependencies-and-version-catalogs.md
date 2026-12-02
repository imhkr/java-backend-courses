# Dependencies and Version Catalogs

The `orders` service compiles on Friday. On Monday, `:orders:test` fails with `NoSuchMethodError`. A developer added an HTTP client to an integration test. The application source did not change, but the test process now loads a different version of a library that was already on its classpath, the set of locations where Java looks for classes.

Three build files mention that library. One declares it directly, another gets it through a framework, and the third copies a version from an old example. Changing the first number makes one test pass, but nobody can explain which version the packaged application will use.

The team moves library coordinates—the group, artifact name, and optional version—into one file. Build files now say what each module needs and where it needs it: application code, tests, or runtime only. A separate set of version rules keeps the framework libraries aligned.

When the next dependency changes, the reviewer can answer three questions without guessing: What did we request? What did Gradle select? What will this process load? Each question has a different source of truth.

**A Gradle version catalog is a named inventory of dependency and plugin coordinates that build scripts can reference; it centralizes declarations, not the versions Gradle ultimately selects.**

## Start With the Classpath

A direct dependency is a library the project declares. A transitive dependency is a library brought in by another dependency. If `orders` declares a Spring Boot starter—a dependency that collects libraries for a particular feature—the starter can bring in Spring Framework without `orders` naming each Framework module.

A Gradle configuration is a named grouping of dependencies with a specific role. You declare dependencies in configurations such as `implementation` and `testImplementation`. Gradle's Java plugin uses those declarations to assemble configurations it can resolve, such as `compileClasspath`, `runtimeClasspath`, and `testRuntimeClasspath`. Resolving a configuration means working out which components and files it needs.

```mermaid
flowchart LR
    I["implementation"] --> C["compileClasspath"]
    I --> R["runtimeClasspath"]
    I --> T["testRuntimeClasspath"]
    O["runtimeOnly"] --> R
    O --> T
    E["testImplementation"] --> T
```
1. `implementation` contributes to `compileClasspath`, so application source can import and compile against those libraries.
2. `implementation` also contributes to `runtimeClasspath`, so the application can load those libraries when it runs.
3. `implementation` contributes to `testRuntimeClasspath`, so tests can run application code with those libraries present.
4. `runtimeOnly` contributes to `runtimeClasspath` but not `compileClasspath`. A JDBC driver discovered at runtime fits here when the application does not import driver classes.
5. `runtimeOnly` also contributes to `testRuntimeClasspath`, so an integration test can use the same driver.
6. `testImplementation` contributes to `testRuntimeClasspath`. It also contributes to test compilation, which is not shown, but does not put test libraries on the application's classpaths.

The distinction matters even when all the code lives in one repository. If a production class imports from a library declared only in `testImplementation`, the test declaration cannot fix production compilation. If tests introduce a second version request for a shared library, the test runtime can select a different version from the application runtime. Inspect the classpath used by the failing process, not whichever report is shortest.

A reusable library has one more choice. The `java-library` plugin adds `api`, which exposes a dependency to consumers at compile time. Use it if a dependency's types appear in the part of your library consumers compile against, such as a public method's parameter or return type. If your library only uses the dependency internally, use `implementation`. Moving an internal dependency to `api` makes consumers compile against more libraries and gives you fewer opportunities to change the implementation without affecting them.

Start with the smallest configuration that expresses the need. If `orders` imports `JdbcClient`, put the starter supplying it in `implementation`. If it uses the driver through JDBC without importing PostgreSQL classes, use `runtimeOnly`. If only tests import JUnit, use `testImplementation`.

**Key points**
- Declare a dependency according to who needs it and when.
- `implementation` and `testImplementation` are declaration points; inspect a resolvable classpath for the selected result.
- Use `api` for a library dependency consumers need to compile against, not to fix a missing import inside the library.

## Build the Catalog

Use a two-project build: `:orders` is the Spring Boot application, and `:order-model` is a plain Java library. The root settings declare both projects and the repositories Gradle can consult for their application dependencies. Plugin resolution is a separate operation; the repository block here is for project dependencies.

`settings.gradle.kts`:

```kotlin
rootProject.name = "order-system"
include("orders", "order-model")

dependencyResolutionManagement {
    repositories {
        mavenCentral()
    }
}
```

Place the inventory in `gradle/libs.versions.toml`. TOML is the configuration format for this file. An alias is the short name a build script uses instead of repeating coordinates. Gradle automatically imports the file at this conventional path as the `libs` catalog.

`gradle/libs.versions.toml`:

```toml
[versions]
boot = "4.2.0"

[libraries]
boot-bom = { module = "org.springframework.boot:spring-boot-dependencies", version.ref = "boot" }
boot-jdbc = { module = "org.springframework.boot:spring-boot-starter-jdbc" }
boot-webmvc = { module = "org.springframework.boot:spring-boot-starter-webmvc" }
postgresql = { module = "org.postgresql:postgresql" }
junit-jupiter = { module = "org.junit.jupiter:junit-jupiter" }
junit-launcher = { module = "org.junit.platform:junit-platform-launcher" }

[plugins]
spring-boot = { id = "org.springframework.boot", version.ref = "boot" }
```

A bill of materials, or BOM, is a published list of dependency versions meant to work together. Gradle imports a Maven BOM as a platform, which contributes dependency constraints. A constraint supplies a version rule for a module if that module is needed; it does not by itself add the module to the classpath. The versionless aliases in this catalog are intentional: this build supplies their versions through the Boot platform.

```mermaid
flowchart LR
    V["boot version"] --> P["spring-boot alias"]
    V --> B["boot-bom alias"]
    P --> PZ["Boot plugin request in orders"]
    B --> I["Platform in implementation"]
    L["Versionless aliases"] --> D["Dependency declarations in orders"]
    I --> C["Application and standard test classpaths"]
    D --> C
```
1. The `boot version` supplies the version for the `spring-boot alias`, so Gradle knows which plugin version the build requests.
2. The same `boot version` supplies the version for the `boot-bom alias`, so the plugin and BOM declarations move together when you edit the catalog.
3. The `spring-boot alias` supplies the Boot plugin request in `orders`. Gradle resolves the plugin separately from project dependencies.
4. The `boot-bom alias` supplies the platform declared in `implementation`. Applying the Boot plugin does not replace this declaration.
5. The `Versionless aliases` supply dependency declarations in `orders`. Their configurations determine which application or standard test classpaths receive each request.
6. The application and standard test classpaths inherit the platform through `implementation`. Gradle resolves each classpath using the dependency requests that apply to it and the platform constraints.

`orders/build.gradle.kts`:

```kotlin
plugins {
    java
    alias(libs.plugins.spring.boot)
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

dependencies {
    implementation(platform(libs.boot.bom)) // Import the version rules.
    implementation(project(":order-model"))
    implementation(libs.boot.jdbc)
    implementation(libs.boot.webmvc)
    runtimeOnly(libs.postgresql) // No driver types in application source.

    testImplementation(libs.junit.jupiter)
    testRuntimeOnly(libs.junit.launcher)
}

tasks.test {
    useJUnitPlatform()
}
```

The toolchain tells Gradle which Java version to use for Java compilation and execution tasks that use it. Make a Java 25 installation available to the build. `useJUnitPlatform()` tells Gradle's test task how to run the tests; it does not add JUnit to the classpath. The dependency declarations supply the test libraries. In this project, the test classpaths inherit the platform through `implementation`, so there is no need to repeat the import for the standard test suite.

`order-model/build.gradle.kts`:

```kotlin
plugins {
    `java-library`
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}
```

The model module has no external dependencies, so it does not need the Boot plugin or the platform. A shared catalog gives both projects access to the same aliases; it does not make both projects use them. If another project starts using one of the versionless aliases, give that project's relevant classpath access to the platform too.

Here is the Boot entry point that the `orders` build packages. The build file supplies the Boot classes it imports; the entry point does not need to import the JDBC driver to make that driver available at runtime.

`orders/src/main/java/com/example/orders/OrdersApplication.java`:

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}
```

A catalog costs an extra lookup when you read a build file. Pay that cost for names that make a declaration clearer or remove repetition. If an alias needs a comment to say which library it means, rename it. In this example, `boot-webmvc` tells the reader more than `web` without repeating the full coordinates.

**Key points**
- Put reusable coordinates in `gradle/libs.versions.toml`; put each project's needs in its build file.
- A catalog alias can omit its version when the classpath receives a version rule from a platform.
- Apply the Boot plugin and import its BOM for distinct reasons; sharing a version key does not combine those operations.

## Under the Hood

Consider `implementation(libs.boot.jdbc)`. The line does not download a JAR. It adds a dependency declaration to a configuration. To see why that matters, separate the build into three phases: initialization identifies the projects, configuration evaluates their build scripts, and execution runs the selected tasks. Dependency resolution happens when something needs a resolvable configuration. A compile task needs files, and a dependency report can ask for the selected graph without compiling anything.

```mermaid
sequenceDiagram
    participant S as Settings
    participant B as Build script
    participant C as Gradle resolver for compileClasspath
    participant R as Repository
    participant T as JavaCompile
    participant J as javac
    S->>B: Establish catalog used to generate libs accessors
    B->>C: Declare dependencies in implementation inherited by compileClasspath
    T->>C: Request compile classpath files
    loop Discover and select components and variants
        opt Remote metadata lookup is needed
            C->>R: Request metadata
            R-->>C: Return metadata or confirm cached metadata is current
        end
        C->>C: Use metadata and constraints to refine the graph
    end
    opt External JARs cannot be reused from cache
        C->>R: Request required JARs
        R-->>C: Return JARs
    end
    C-->>T: Provide selected dependency files
    T->>J: Supply compile classpath
```
1. `Settings` identifies the projects and establishes the catalog Gradle uses to generate `libs` accessors for project scripts.
2. The build script declares the starter and platform in `implementation`. `compileClasspath` inherits those declarations; this does not trigger resolution.
3. When Gradle needs the files for `JavaCompile`, it resolves `compileClasspath`.
4. Gradle uses metadata to discover dependencies and constraints, select component versions, and match variants. These steps can repeat as the graph changes. A variant describes how to consume a component, for example for Java API or runtime use.
5. Gradle reuses cached metadata where possible and consults repositories when it needs to fetch or revalidate metadata.
6. To obtain external JARs for the selected graph, Gradle reuses cached artifacts or retrieves them from a repository as needed.
7. Gradle makes the resulting dependency files available to `JavaCompile`.
8. `JavaCompile` supplies the classpath to `javac`. The compiler reads the files; it does not interpret the catalog or resolve dependencies.

The diagram shows the logical order, not one network request per box. Reading a starter's metadata can reveal another dependency whose metadata Gradle still needs. A warm build may reuse metadata and artifacts without fetching either. The compiler only sees the selected files, regardless of how Gradle obtained them.

Gradle establishes the catalog while processing settings and generates typed accessors before evaluating the project build script that uses them. `libs.boot.jdbc` is a `Provider<MinimalExternalModuleDependency>`: a Gradle handle for a dependency description, not a handle to a downloaded JAR. `DependencyHandler` is the Gradle API that accepts declarations in `dependencies { ... }`; with `platform(...)`, it marks the BOM request as a platform dependency.

The Java plugin sets up `Configuration` objects for declaration and resolution. `compileClasspath` asks for variants suitable for compilation; `runtimeClasspath` asks for variants suitable for execution. Gradle matches those requests using attributes, named properties that describe what a consumer needs and what a producer offers. A library published with separate API and runtime variants can expose different transitive dependencies to those two classpaths. That is one reason a compile report is not a runtime inventory.

During resolution, think of the dependency graph as components joined by requests. A request can come straight from your script or from published metadata. For example, one edge may request version `1.4` of a module and a different edge may request `1.6`. For ordinary competing version requests, Gradle normally selects the higher version of the same module. Strict constraints and other resolution rules can change the selection or cause resolution to fail. A catalog entry requesting `1.4` has no special priority just because the team put it in a central file.

A BOM participates in that same resolution. Importing it using `platform(...)` makes its dependency constraints available to the configuration. It does not put every library listed in the BOM on the classpath, and ordinary BOM version recommendations do not freeze the classpath. If a stronger requirement or a competing version request changes the result, look at the selection reason before deciding how to respond.

You can inspect the resolved graph through public Gradle APIs: `Configuration.incoming.resolutionResult` exposes a `ResolutionResult`, with selected components represented by `ResolvedComponentResult` and dependency edges by `DependencyResult`. Artifact resolution is distinct from graph resolution: a graph report can explain why a module was selected without needing every selected JAR. Avoid querying concrete configuration files at the top level of a build script just to print them. That can pull resolution forward into configuration, including on invocations that never need those files.

This work belongs to the Gradle build process, normally the Gradle daemon when enabled. It is not an application thread fetching libraries when Spring starts. Gradle's `JavaCompile` task supplies its compile classpath to the compiler selected by the toolchain. A test task launches test execution with its own runtime classpath; a packaged service runs with the files shipped in its archive. The three stages can disagree about what is available because they use different inputs, not because Java re-resolves the build.

### See It Yourself

Run these from the root of the example build using its Gradle wrapper:

```bash
./gradlew :orders:dependencies --configuration runtimeClasspath
./gradlew :orders:dependencyInsight \
  --configuration runtimeClasspath --dependency org.postgresql:postgresql
./gradlew :orders:dependencyInsight \
  --configuration testRuntimeClasspath --dependency org.springframework:spring-core
./gradlew :orders:compileJava --info
```

`dependencies` shows the tree of requests and selections. `dependencyInsight` starts from the selected module and explains the paths and reasons that led to it. Check the PostgreSQL report for the runtime driver and its version source. For a test-only failure, run the Spring Core query again with `runtimeClasspath` and compare the selected versions. `compileJava --info` lets you inspect compilation and toolchain activity; if the task is up to date, it may not invoke the compiler.

**Key points**
- Reading a catalog alias gives you a dependency description; adding it to a configuration declares the request without resolving a JAR.
- Gradle resolves each classpath using requests, published metadata, constraints, and variant attributes.
- Use `dependencyInsight` on the failing classpath to explain a selection before changing any versions.

## Keep Production Predictable

Suppose a developer wants a newer driver and adds a coordinate beside the catalog alias. Both declarations name the same module. They do not create two isolated drivers; they create competing inputs to one resolution. If a framework upgrade later changes the BOM recommendation, the extra request stays in the build, with no record of why it belongs there.

Wrong, inside `orders/build.gradle.kts`:

```kotlin
dependencies {
    runtimeOnly(libs.postgresql)
    runtimeOnly("org.postgresql:postgresql:42.7.5") // An unmanaged second request.
}
```

Right, when there is no approved reason to depart from the framework's recommendation:

```kotlin
dependencies {
    implementation(platform(libs.boot.bom)) // Keep the framework's version rules.
    runtimeOnly(libs.postgresql) // Declare this driver once.
}
```

A legitimate exception might be a driver update required before the next framework release. Start by proving which version is selected. Apply the approved change as a deliberate version rule in the affected scope, document why it exists, and test the packaged service against the database. A strict constraint can reject incompatible requests, but it also narrows what the graph can resolve. Use one when an incompatible selection should fail the build, not as a substitute for investigating a conflict.

```mermaid
flowchart TD
    F["Failure or version change"] --> I["Inspect the failing classpath"]
    I --> D{"Is the selection acceptable?"}
    D -->|Yes| N["Keep the version rules"]
    D -->|No| S["Fix the source of the request"]
    N --> V["Verify the packaged service"]
    S --> V
```
1. A `Failure or version change` tells you what to investigate, such as a linkage error or a driver upgrade. It does not tell you which declaration caused it.
2. `Inspect the failing classpath` identifies the selected module and the paths that requested it. Use the test classpath for a test failure and the application runtime classpath for a packaging issue.
3. `Is the selection acceptable?` asks whether that version meets the service's compatibility and security requirements. The highest selectable version is not automatically the right one.
4. On `Yes`, `Keep the version rules`. Look for another cause, such as a different copy in the deployed archive, rather than adding a pin that cannot fix the failure.
5. On `No`, `Fix the source of the request`. Remove a stale direct declaration, change the dependency that introduced it, or add a scoped constraint when an exception is necessary.
6. Both branches reach `Verify the packaged service`, because a successful graph report says what Gradle selected, not whether the running application can execute the affected code.

Resist excluding a transitive module just to make its name disappear from the report. An exclusion removes the module from a dependency path; another path can still bring it in. If all paths disappear and some library still needs the module, the service can compile but fail to load a class when it reaches that code. For `orders`, exercise a real database connection and a query. An HTTP endpoint that only returns a health string does not test the driver.

Use dependency locking when release builds need to reuse reviewed selections. A lock records selected module versions for configurations you lock. It is different from a catalog, which records declared coordinates, and from an artifact cache, which stores files Gradle can reuse.

Add locking to `orders/build.gradle.kts`:

```kotlin
dependencyLocking {
    lockAllConfigurations() // Lock the project configurations as they resolve.
}
```

Create the lock state deliberately. For this small project, the dependency report gives Gradle a way to resolve the project's configurations without building the app:

```bash
./gradlew :orders:dependencies --write-locks
git diff -- orders/gradle.lockfile
git status --short -- orders/gradle.lockfile
```

On the first run, the lockfile can be untracked, so `git diff` alone may show nothing. Review and commit `orders/gradle.lockfile` with the configuration change. For subsequent upgrades, review the changed selections, not just the catalog version that triggered them. Do not write locks on every ordinary CI run: a verification run should use the reviewed lock state, not silently replace it.

Locking costs maintenance when you upgrade, and it does not verify artifact bytes or make a repository available. Artifact verification and reliable repository access solve those separate problems. It also cannot prove that a selected version behaves correctly under production traffic. A library used only by a scheduled job or a rare request may fail long after startup; test the path that actually uses it.

**Key points**
- Fix the declaration or constraint that caused the bad selection instead of adding a duplicate request.
- Exclusions remove paths, not a library's need for the excluded classes.
- Lock reviewed selections when reproducibility matters, and still test the packaged runtime.

## What Version Catalogs Are NOT

```mermaid
flowchart LR
    Q["What do I need to know?"] --> A["Declared coordinates"]
    Q --> B["Version rules"]
    Q --> C["Selected versions"]
    A --> D["Build script and any catalog aliases it uses"]
    B --> E["Platform or constraints"]
    C --> F["Resolved classpath report"]
    C --> G["Recorded selections in lock state, if present"]
```
1. Start at `What do I need to know?` A dependency review goes faster when you separate the declaration, the rules, and the result.
2. For `Declared coordinates`, start with the build script. If a declaration uses an alias, look up the coordinates in the catalog.
3. For `Version rules`, check platforms and constraints. Rules can also arrive through transitive metadata.
4. For `Selected versions`, use the resolved classpath report to see the current result. Consult lock state separately to see which versions were recorded for that configuration, if it was locked.

### Not a Lockfile

Changing `[versions]` changes requests made through aliases that reference that entry. It does not rewrite every transitive request. A lockfile records resolved versions, including libraries you never put in the catalog. If a reviewer asks what changed in the runtime graph, compare the runtime reports or lock changes rather than counting edits to the TOML file.

### Not a Platform

A catalog can name a BOM, but the alias does not import it. This matters when a second application copies a versionless alias without copying the version rules. The alias can still resolve to coordinates in the build script while classpath resolution fails because nothing provides a usable version.

Wrong and right alternatives for the same consumer:

```kotlin
dependencies {
    // Wrong: this treats the BOM as an ordinary library request.
    // implementation(libs.boot.bom)

    implementation(platform(libs.boot.bom)) // Right: import its constraints.
    implementation(libs.boot.webmvc)
}
```

### Not a Module Boundary

Two projects using `libs.boot.webmvc` both declare a web dependency. The catalog does not check whether the model project ought to use Spring MVC, and it does not expose `:order-model` to `:orders`. The project dependency does that explicitly. Keep architecture visible in project declarations: a plain model module can stay plain even when every alias is available to it.

**Key points**
- A catalog names requests; a lock records resolved versions.
- `platform(...)` imports version constraints; referring to the BOM alias alone does not.
- Shared aliases do not decide which modules may depend on which libraries.

## Putting It All Together

Take the original test failure as a review exercise. Start from the failing process, inspect its classpath, and find the requesting path. If the test-only HTTP client introduces a competing version, decide whether to upgrade that client, replace it, or change the version policy. Do not make the application runtime match a broken test runtime just because matching numbers looks tidy.

```mermaid
flowchart LR
    A["Declare the dependency"] --> B["Inspect the selection"]
    B --> C["Build and test"]
    C --> D["Inspect the Boot archive"]
    D --> E["Exercise the database path"]
```
1. `Declare the dependency` in the smallest correct configuration. Use the PostgreSQL alias in `runtimeOnly` for this application.
2. `Inspect the selection` to confirm which driver version the runtime classpath receives and why Gradle picked it.
3. `Build and test` to check application and test compilation, test execution, and Boot packaging.
4. `Inspect the Boot archive` to check that the application artifact contains the driver that the runtime report predicts.
5. `Exercise the database path` with that packaged service and a configured database. Loading classes and executing a query verifies behavior that examining the archive cannot.

With the example files in place and a Gradle wrapper at the root, run:

```bash
./gradlew :orders:dependencyInsight \
  --configuration runtimeClasspath --dependency org.postgresql:postgresql
./gradlew :orders:test :orders:bootJar

archive=orders/build/libs/orders.jar
jar --list --file "$archive" | grep '^BOOT-INF/lib/postgresql-'
```

The archive command assumes the example's default archive name and that `jar` is available from the JDK. It checks for a PostgreSQL JAR in the executable Boot archive; it does not start the application. For a release, follow it with a database smoke test against the packaged service. If the failure affects only tests, inspect `testRuntimeClasspath` separately even when the Boot archive looks correct.

A useful dependency change is easy to review: the catalog diff identifies the coordinates that changed, the build file explains why a project needs them, and a classpath report or lockfile diff shows the actual selections. Keep those three jobs separate. The next person investigating a failure can then start with evidence instead of trying version numbers until the error goes away.

**Key points**
- Review a dependency change as a declaration, a version rule, and a resolved result.
- Check test and deployment classpaths separately when their behavior differs.
- Verify both what the artifact contains and what the running service can do.
