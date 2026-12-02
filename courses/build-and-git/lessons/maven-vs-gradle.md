# Maven vs Gradle

Your team ships a Spring Boot orders service. The build compiles Java 25, runs tests, and packages an executable JAR. A new developer needs one command to check a change. The release pipeline needs one artifact it can deploy without guessing which file to pick.

With Maven, the team runs `./mvnw clean verify`. Maven follows an ordered build sequence and runs the plugin operations attached to it. The command is familiar across the company, but the team must know which checks are actually attached to that sequence.

A second team uses Gradle. Its developers can package the service with `./gradlew bootJar` without running tests. That is useful for a quick local rebuild, but a pipeline that substitutes that command for Maven’s `verify` has quietly dropped the test gate.

Both teams settle on the same release contract: compile for Java 25, run the required tests and checks, and produce exactly one executable JAR for deployment. Now they can compare the tools without confusing a faster command with an equivalent build.

**Maven and Gradle are build tools that turn declared dependencies, build rules, and a requested command into checked and packaged software, but they differ in how they decide which work to run.**

## Start With the Build Contract

A build contract states what a successful command guarantees. For the orders service, the release contract has three parts: the application targets Java 25, its tests pass, and the pipeline gets an executable JAR with a known name. A **JAR** is a Java archive; an executable Spring Boot JAR also includes the runtime dependencies and a launcher so it can run with `java -jar`.

Maven organizes work into **lifecycles**, which are ordered sequences of **phases**. A phase is a named point such as `test`, `package`, or `verify`. A **plugin** supplies executable operations called **goals**. When you request `verify`, Maven visits the preceding phases in the same lifecycle and runs the goals bound to them. A phase with no bound goal adds no work by itself.

Gradle organizes work into **tasks**, which are named units of work. The Java and Spring Boot plugins register tasks and connect them through dependencies. A task dependency says that one task must be included and completed before another can run. Gradle starts from the tasks you request and follows those dependencies. `build` and `bootJar` can therefore select different work even though both can leave an executable JAR on disk.

```mermaid
flowchart LR
    M["Maven: verify"] --> P["Phases through verify"]
    P --> G["Bound plugin goals"]
    R["Gradle: build"] --> T["Selected task dependencies"]
    T --> A["Task actions"]
    G --> C["Tests pass and Boot JAR exists"]
    A --> C
```

1. **Maven: verify** selects **Phases through verify**. This includes `test` and `package`, so you do not list them separately.
2. **Phases through verify** selects **Bound plugin goals**. The project's packaging and plugin configuration decide which operations those phases contain.
3. **Gradle: build** selects **Selected task dependencies**. Gradle follows links from `build` to verification and assembly work.
4. **Selected task dependencies** determines which **Task actions** are eligible to run. A selected task can still be skipped when Gradle determines its work is unnecessary.
5. **Bound plugin goals** and **Task actions** both lead to **Tests pass and Boot JAR exists** for the configuration in this lesson. Neither tool promises that outcome independently of its build rules.

The distinction matters when you add a check. If a Maven goal is bound to `verify`, stopping at `package` omits it. If a Gradle task is registered but is not requested or connected to `check` or another selected task, `build` can omit it. In both cases, ask where the check enters the execution plan rather than whether it appears in a build file.

Start with Maven when the team already shares a parent POM, a release pipeline, and conventions that meet the service’s needs. A **POM**, or Project Object Model, is Maven’s XML project descriptor. Consider Gradle when the team needs to express build work as explicit dependencies between tasks, or when measurements show that repeated work with unchanged inputs is an important cost. Switching tools is expensive if you must also recreate publishing rules, code generation, and developer workflows just to get back to the same contract.

**Key points**
- Compare what success means, not commands with similar names.
- Maven selects phases and executes bound goals; Gradle selects tasks and their dependencies.
- A check that is declared but not selected cannot fail the build.

## Build the Same Service Both Ways

Use the same Java source and test in either project layout. The endpoint deliberately returns a fixed value so the example teaches build behavior rather than application design.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}

@RestController
class OrderStatusController {

    @GetMapping("/orders/status")
    String status() {
        return "accepting-orders";
    }
}
```

Place that source in `src/main/java/com/example/orders/OrdersApplication.java`. Place the following test in `src/test/java/com/example/orders/OrderStatusControllerTest.java`. It checks the controller’s return value without starting Spring. It does not check the HTTP mapping; that distinction matters when you decide what coverage a release gate actually provides.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class OrderStatusControllerTest {

    @Test
    void reportsThatOrdersAreAccepted() {
        var controller = new OrderStatusController();

        assertEquals("accepting-orders", controller.status());
    }
}
```

The Maven configuration uses the Spring Boot starter parent. A **parent POM** supplies inherited defaults. Here it supplies dependency and plugin management and configures the `repackage` execution when the Boot plugin is declared. Dependency management supplies versions for dependencies you choose to declare; it does not add every managed dependency to the application.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>orders</artifactId>
    <version>0.1.0</version>

    <properties>
        <java.version>25</java.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc-test</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
                <!-- Declaring the plugin activates the inherited repackage execution. -->
            </plugin>
        </plugins>
    </build>
</project>
```

Save the descriptor as `pom.xml` and run Maven on JDK 25 for this example. The `java.version` property configures the compilation target through the Boot parent; it does not install that JDK. The dependency with `test` scope is available to compile and run tests but is not part of the application’s runtime dependencies.

```bash
./mvnw clean verify
java -jar target/orders-0.1.0.jar
```

The Gradle equivalent uses the Kotlin DSL, Gradle’s Kotlin-based build configuration language. Set `rootProject.name` so the project and its archive do not pick up an arbitrary checkout directory name.

```kotlin
rootProject.name = "orders"
```

Put that line in `settings.gradle.kts`. In `build.gradle.kts`, apply the Java and Spring Boot plugins, then import Boot’s **BOM**, or bill of materials. A BOM lists dependency version constraints. Gradle’s `platform(...)` imports those constraints for dependency resolution; it does not install Maven’s inherited plugin configuration.

```kotlin
import org.gradle.api.tasks.bundling.Jar
import org.gradle.api.tasks.testing.Test
import org.gradle.jvm.toolchain.JavaLanguageVersion
import org.springframework.boot.gradle.tasks.bundling.BootJar

plugins {
    java
    id("org.springframework.boot") version "4.2.0"
}

group = "com.example"
version = "0.1.0"

java {
    toolchain {
        languageVersion.set(JavaLanguageVersion.of(25))
    }
}

repositories {
    mavenCentral()
}

dependencies {
    implementation(platform("org.springframework.boot:spring-boot-dependencies:4.2.0"))
    implementation("org.springframework.boot:spring-boot-starter-webmvc")
    testImplementation("org.springframework.boot:spring-boot-starter-webmvc-test")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

tasks.named<Test>("test") {
    useJUnitPlatform()
}

tasks.named<Jar>("jar") {
    enabled = false
}

tasks.named<BootJar>("bootJar") {
    archiveFileName.set("orders-0.1.0.jar") // Give the release pipeline one exact path.
}
```

The Java **toolchain** is Gradle’s way to select the JDK used by Java tasks. Make JDK 25 available to Gradle; this script does not set up a toolchain download service. `testImplementation` keeps the test starter out of the production runtime, and `useJUnitPlatform()` tells the `test` task how to discover and run the JUnit tests. The plain `jar` task is disabled because this service ships an executable, not a library.

```bash
./gradlew clean build
java -jar build/libs/orders-0.1.0.jar
```

Both commands assume the respective **wrapper** is committed. A wrapper is a repository-provided launcher that uses the build-tool distribution configured for the project. It pins Maven or Gradle, not the JDK. For an actual repository, keep the wrapper files in version control and provision the required JDK on developer machines and CI workers.

```mermaid
flowchart LR
    S["Shared Java sources and test"] --> V
    S --> B
    M["pom.xml"] --> V["clean verify"]
    G["build.gradle.kts"] --> B["clean build"]
    V --> T["target/orders-0.1.0.jar"]
    B --> L["build/libs/orders-0.1.0.jar"]
```

1. **Shared Java sources and test** are the inputs to both examples. **pom.xml** declares how Maven builds them, and **build.gradle.kts** declares how Gradle builds them; the Java files do not generate either descriptor.
2. **pom.xml** configures **clean verify**: remove prior output, compile and test, and repackage the application JAR.
3. **build.gradle.kts** configures **clean build**: remove prior output and run the tasks selected for verification and assembly.
4. **clean verify** produces the executable **target/orders-0.1.0.jar**. Maven’s Boot packaging can also leave the original archive under a different suffix; deploy the named executable, not a directory glob.
5. **clean build** produces the executable **build/libs/orders-0.1.0.jar**. The example disables the plain JAR and explicitly names the executable.

**Key points**
- Share the application and test sources when comparing builds.
- A Maven parent can supply both dependency versions and plugin settings; a BOM supplies dependency version constraints.
- Pin the build tool with a wrapper, and provision the JDK separately.
- Give deployment an exact archive path.

## Under the Hood

Neither wrapper understands your application. The Maven wrapper starts Maven, and the Gradle wrapper starts the Gradle client. The differences begin after startup: Maven builds a project model and calculates a list of goal executions; Gradle configures a project and selects a graph of tasks. Both eventually need a compiler, test execution, and archive creation, but they reach those operations in different ways.

### Maven: From Phase to Plugin Goal

Start at the Maven `<plugin>` declaration. Maven reads `pom.xml`, resolves the parent, and builds the **effective POM**: the model after inheritance and other applicable model configuration have been combined. By the time Maven plans the build, it can see the inherited Boot `repackage` execution contributed by the starter parent and the plugin declaration that activates it. The effective POM is a model, not a transcript of the work Maven has done.

For a JAR project, lifecycle mappings associate phases with goals such as `compiler:compile`, `surefire:test`, and `jar:jar`. The Boot plugin adds `spring-boot:repackage` in `package`. Internally, Maven represents a planned invocation with a `MojoExecution`, which identifies the plugin goal and its execution configuration. A **Mojo** implements the plugin goal. Maven calculates the executions needed through the requested phase and supplies the dependencies and configuration required by each goal.

```mermaid
sequenceDiagram
    participant U as Developer
    participant M as Maven
    participant C as Compiler
    participant T as Surefire
    participant J as Packaging
    U->>M: Request verify
    M->>M: Build model and goal plan
    M->>C: Compile main and test sources
    C-->>M: Compiled classes
    M->>T: Run unit tests
    T-->>M: Test result
    M->>J: Create and repackage JAR
    J-->>M: Executable JAR
    M-->>U: Report build result
```

1. **Developer** asks **Maven** for `verify`. The sequence shows the default build lifecycle; a preceding `clean` request runs the separate clean lifecycle first.
2. **Maven** builds the project model and the goal plan. Packaging defaults supply standard goals; the project and its parent supply additional execution configuration.
3. **Maven** invokes the compile and test-compile goals, represented by **Compiler**. **Compiler** leaves compiled classes in the build output directories and returns control to **Maven**.
4. **Maven** invokes **Surefire** in the `test` phase. **Surefire** runs the tests and returns a test result. If that result fails the build, Maven does not proceed to packaging in this sequence.
5. **Maven** invokes **Packaging** in the `package` phase. **Packaging** represents two goals: the JAR plugin writes the ordinary archive, then the Boot plugin reads and repackages it. The executable JAR is the file those goals leave for **Maven** to report on; it is not a Java return value from a goal.
6. **Maven** continues through `verify`, executing any remaining bound goals, then reports the build result to **Developer**. This example does not configure a separate `verify`-phase goal.

In this single-module example, Maven drives the planned goal executions in order. Test execution can cross a process boundary: Surefire can launch a separate JVM to run tests, then collect the result. That is distinct from Maven running multiple modules concurrently. A forked test JVM also explains why a setting on the Maven process is not automatically a test framework setting.

### Gradle: From a Task Name to a Graph

Start at `tasks.named<Test>("test")`. A **task provider** is a handle to a task that lets the build attach configuration without requiring the task instance immediately. `named` locates the registered task and attaches configuration for `useJUnitPlatform()`. It neither runs the test nor makes `test` a dependency of every command. The Java plugin already connects `test` to `check`.

Gradle separates **initialization**, **configuration**, and **execution**. During initialization, it reads settings and establishes which projects are in the build. During configuration, it applies plugins and evaluates build scripts. Plugins register tasks and establish conventions. Gradle resolves the selected work from the requested task names and task relationships, creating task instances when it needs them. During execution, it evaluates whether selected work needs to run and executes eligible task actions. This describes an invocation that configures the build; the configuration cache can let a later invocation reuse that work.

```mermaid
sequenceDiagram
    participant U as Developer
    participant C as Gradle client
    participant D as Gradle daemon
    participant T as Test worker
    participant J as bootJar
    U->>C: Request build
    C->>D: Send build request
    D->>D: Configure and select tasks
    Note over D,J: One possible task order, bootJar does not depend on test
    opt Test actions need to run
        D->>T: Run tests in a worker JVM
        T-->>D: Report test result
    end
    opt Build continues and bootJar actions need to run
        D->>J: Package the executable JAR
        J-->>D: Packaging completes, executable JAR on disk
    end
    D-->>C: Return build result
    C-->>U: Report build result
```

1. **Developer** requests `build` from the **Gradle client**.
2. **Gradle client** sends the request to the **Gradle daemon**, the build process that can remain running for subsequent invocations.
3. **Gradle daemon** configures the build and selects tasks. `build` depends on `check` and `assemble`; `check` brings in `test`, and the Boot plugin connects `bootJar` to `assemble`. Compilation and resource processing are selected where their consumers need those outputs.
4. **Gradle daemon** starts a **Test worker** JVM if the `test` task has work to do. **Test worker** runs the tests and reports the result to **Gradle daemon**.
5. **Gradle daemon** runs **bootJar** if packaging work is needed. **bootJar** writes the executable JAR. The diagram shows one possible order, not a dependency from `test` to `bootJar`: both belong to `build`, and the existence of the JAR alone does not prove that tests passed.
6. **Gradle daemon** returns the overall result to **Gradle client**, which reports it to **Developer**. The build is successful only if the required work succeeds.

The graph tells Gradle what work belongs in the invocation; **task inputs and outputs** tell it whether existing results can be reused. Inputs include things such as source files and classpaths. Outputs include files such as compiled classes and test reports. For a task that supports the check, Gradle can compare current file fingerprints and configuration values with a previous execution and skip actions when the inputs and outputs are unchanged. An **up-to-date check** reuses outputs already in the workspace. A **build cache** can restore outputs from an earlier execution for an eligible task with a matching key, even if those outputs are missing locally. The daemon saves process startup work; it is not either of those reuse mechanisms.

### See It Yourself

Run these commands from the relevant project directory. The Maven help goal displays the inherited model, while the actual build log shows which goals execute. In the Gradle project, `--dry-run` shows task selection without executing task actions; it still needs to configure the build.

```bash
./mvnw help:effective-pom
./mvnw verify

./gradlew bootJar --dry-run
./gradlew build --dry-run
./gradlew build --info
./gradlew build --info
```

In Maven’s output, look for the Boot `repackage` execution and compare it with the order of compiler, Surefire, and packaging goals. In Gradle’s two dry runs, look for `test` in the `build` plan and its absence from the `bootJar` plan. Run the two real Gradle builds without editing or cleaning between them. On the second run, look for `UP-TO-DATE` on tasks whose inputs and outputs did not change. A no-source task or a disabled task can show a different outcome; do not count it as an up-to-date result.

**Key points**
- Maven merges the project model, then plans plugin goal executions through the requested phase.
- Gradle configures projects, selects a task graph, then decides which selected actions need to run.
- Gradle’s packaging task is not a test gate, even when both tasks belong to the same build.
- Inspect the effective POM and execution log for Maven; inspect task selection and outcomes for Gradle.

## Production Trade-offs and Failure Modes

The most expensive migration bug is not a slow build. It is a green pipeline that checks less than the old one. If a Maven project binds an integration test or policy check to `verify`, neither `mvn package` nor `gradle bootJar` is an equivalent release command. The first stops before `verify`; the second selects packaging work. Even `gradle build` is insufficient until you connect an equivalent check to the selected task graph.

```bash
# Wrong for a Maven release gate with checks bound to verify:
./mvnw clean package

# Right: include the verify phase and its bound checks.
./mvnw clean verify

# Wrong as a Gradle release gate: packaging does not require tests.
./gradlew bootJar

# Right for this project: select both verification and assembly.
./gradlew build
```

For a release job, stop on a failed command and upload the artifact only after the gate succeeds. Do not configure the artifact upload to run regardless of the build result just because the archive exists. Gradle can package the JAR independently of testing, and either tool can encounter files left by an earlier command in a reused checkout.

```mermaid
flowchart TD
    C["Choose CI command"] --> P["Packaging only"]
    C --> V["Verification and packaging"]
    P --> U["Archive without proof of the full release gate"]
    V --> S["Release build succeeds"]
    V --> F["Release build fails"]
    S --> A["Upload exact archive"]
    F --> N["Stop release"]
```

1. **Choose CI command** has two branches: **Packaging only** asks for the deliverable, while **Verification and packaging** asks for the deliverable and the configured checks.
2. **Packaging only** leads to **Archive without proof of the full release gate**. In this example, Maven’s `package` runs the unit tests but omits checks bound to `verify`; Gradle’s `bootJar` does not select `test`.
3. **Verification and packaging** leads to **Release build succeeds** only when the whole command succeeds. A failure in compilation, verification, or packaging leads to **Release build fails**.
4. **Release build succeeds** leads to **Upload exact archive**. Use the path defined by the build rather than every JAR in the output directory.
5. **Release build fails** leads to **Stop release**. Do not promote an archive even if packaging already wrote one.

A second failure mode is an unexpected dependency version. A **transitive dependency** is a dependency brought in by another dependency. For unmanaged conflicts, Maven normally prefers the version at the shorter path from the project; Gradle normally selects the highest requested version in a conflict, subject to constraints and other resolution rules. A BOM narrows drift but does not make the two resolution algorithms identical. Compare the runtime graph when migrating, especially if a library changes without a corresponding edit to the service’s direct dependencies.

```bash
./mvnw dependency:tree \
  -Dscope=runtime \
  -Dincludes=org.slf4j:slf4j-api

./gradlew dependencyInsight \
  --configuration runtimeClasspath \
  --dependency slf4j-api
```

Use the Maven tree to identify which path introduced the dependency. Use Gradle’s report to identify the selected version and the reasons for the selection. Investigate differences before adding a version override. Forcing the old version without understanding the new graph can put one library back on a version that another library no longer supports.

A third failure mode is saturation on a shared CI worker. A Gradle daemon, forked test JVMs, and parallel jobs all consume real memory. Maven’s module parallelism and Surefire forks can create the same pressure. If a worker already runs several jobs, increasing concurrency inside every job can make the queue slower by causing contention or memory exhaustion. Limit concurrency at the layer you control, and change one setting at a time so you can tell what helped.

```bash
./mvnw -T 1 clean verify
./gradlew --max-workers=2 clean build
```

These are diagnostic starting points, not equivalent limits. Maven’s `-T` controls build concurrency across modules, not Surefire forks; it has little to change in this single-module example. Gradle’s `--max-workers` limits Gradle worker concurrency, not every thread an application or test framework might start. If tests themselves spawn too many JVMs or threads, tune the test configuration too.

Finally, measure the scenario you intend to improve. A repeat Gradle build with unchanged files answers a different question from a clean release on a fresh worker. The first can reuse existing outputs. The second has to recreate them unless an eligible cache hit restores them. Separately compare time spent downloading dependencies, running tests, and waiting for a worker. Do not redesign the build to save compilation time when the queue or test suite dominates.

**Key points**
- Match release checks and artifact selection before comparing performance.
- Inspect the resolved runtime graph, not just the declared dependency versions.
- More workers can slow a shared runner; build concurrency and test concurrency are separate controls.
- Measure clean builds and repeat builds separately.

## What Maven vs Gradle Is NOT

```mermaid
flowchart LR
    Q["Build tool choice"] --> X["Not XML versus Kotlin alone"]
    Q --> S["Not a universal speed ranking"]
    Q --> R["Not a release policy"]
```

1. **Build tool choice** leads to **Not XML versus Kotlin alone**: the important difference is how the tools select and configure work.
2. **Build tool choice** leads to **Not a universal speed ranking**: build time depends on the requested work, available resources, and what can be reused.
3. **Build tool choice** leads to **Not a release policy**: the repository and CI configuration must define what can ship.

### Not XML Versus Kotlin Alone

Maven’s constrained descriptor makes a conventional build easier to scan across many services. You still need to understand the parent and the plugin bindings a child inherits. Gradle’s Kotlin DSL can express shared rules as code, but arbitrary code in the build script can make configuration slower or behavior harder to predict. Prefer ordinary plugin conventions until the team has a rule worth encapsulating and maintaining.

### Not a Universal Speed Ranking

Gradle can avoid repeating eligible work when inputs and outputs permit it. That does not make a database integration suite finish sooner, or make a clean worker already have its dependencies. Maven can be a better choice for a team whose builds are dominated by tests and whose existing release tooling already meets the contract. Compare elapsed time for the same checks and artifact on comparable workers.

### Not a Release Policy

A tool can execute checks, but it does not decide which checks a company requires or whether a failure blocks deployment. `verify` is a Maven phase, not proof that your security or integration checks were attached. `check` is a Gradle task others can depend on or attach work to, not proof that every registered check is included. A release policy becomes real when the CI command selects the checks and promotion depends on its success.

**Key points**
- Build readability depends on conventions and ownership, not only syntax.
- Execution-time comparisons need equivalent work and comparable environments.
- Phase and task names do not substitute for configured checks.

## Putting It All Together

For an existing Maven orders service, keep Maven unless you can name a problem and show why a tool change would solve it. A standard Boot package, a shared parent, and a release process the team can explain are good reasons to stay. If the service repeatedly runs expensive, separable work, first measure which steps repeat and whether declaring their inputs and outputs accurately would let Gradle avoid that work.

When a move is justified, migrate one service as a pilot. Write down the old command, the test suites it runs, the resolved runtime dependencies, and the named artifact. Build the replacement from the same revision and check those contracts before comparing speed. Do not require byte-for-byte identical Maven and Gradle archives just to establish application equivalence; verify the intended contents and run the artifact in the target environment. If identical bytes are a release requirement, treat that as a separate reproducibility check.

```mermaid
flowchart TD
    B["Record current contract"] --> P["Build one pilot"]
    P --> E["Verify tests and artifact"]
    E --> M["Measure comparable builds"]
    E --> F["Fix contract gaps"]
    F --> P
    M --> D["Keep or switch"]
```

1. **Record current contract** captures the production build command, required checks, runtime dependencies, and deployed artifact, then supplies that baseline to **Build one pilot**.
2. **Build one pilot** implements the alternative for a single service and hands its results to **Verify tests and artifact**.
3. **Verify tests and artifact** leads to **Fix contract gaps** if required work is missing or the artifact differs in a way that matters. **Fix contract gaps** sends the pilot back to **Build one pilot** for another run.
4. **Verify tests and artifact** leads to **Measure comparable builds** once the release contracts match. Compare clean CI runs and repeat local runs as separate cases.
5. **Measure comparable builds** informs **Keep or switch**. Include the cost of maintaining wrapper updates, shared conventions, and CI integration, not just the duration of a single build.

Before cutover, prove that CI rejects a real failure. On a disposable branch, temporarily change the expected value in `OrderStatusControllerTest` and run both candidate release commands. Each should fail, and the upload step should not be reached. Restore the test, run the commands again, and start each executable with JDK 25. From a separate terminal, make the same request to each running service, one at a time.

```bash
curl --fail --silent --show-error http://localhost:8080/orders/status
```

The expected response body is `accepting-orders`. This smoke check exercises the executable archive and HTTP wiring that the unit test deliberately does not cover. It does not replace the release gate; it verifies a different part of the contract.

The decision is then concrete. Keep Maven if its conventions meet the contract at an acceptable cost. Switch to Gradle if the pilot preserves that contract and offers a measured advantage your team can maintain.

**Key points**
- Write down what a successful build promises before changing tools.
- Test both the success path and the path that must block deployment.
- Choose the tool whose benefits justify the cost of owning the build.
