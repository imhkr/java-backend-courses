# Maven Lifecycle, Plugins, and Repositories

You change how a Java order service calculates a line total. `mvn compile` succeeds, so you send a teammate the file you find under `target/`. It is yesterday’s Java archive, or JAR: Maven updated the compiled classes, but you never asked it to rebuild the archive.

You switch to `mvn package`. This time Maven runs the unit tests and makes a fresh JAR. But the release build has another requirement: none of the libraries the application uses may be an unfinished development version. The JAR can exist even if that check would fail.

You run `mvn verify` and see the extra check run. Now you can answer whether the build passed, but your teammate still cannot use the new version from their own Maven project. Passing a build and making its output available are separate operations.

Maven calls a named build output an *artifact* and stores artifacts in a *repository*, where another build can find them by name and version. `mvn install` puts the artifact in a repository on your machine. To make it available to the team, you need to publish it to a shared repository.

**A Maven build lifecycle is an ordered series of stages, with specific build actions attached to the stages where they belong.**

## Choose the Phase by the Result You Need

A stage in a Maven lifecycle is called a *phase*. An action is called a *goal*. Goals come from *plugins*: separately versioned pieces of build software. The compiler plugin, for example, provides a goal named `compile`. A *binding* tells Maven to run that goal when it reaches the `compile` phase. The two names happen to match, but the phase is a place in the order and the goal is work performed at that place.

When you ask for a phase, Maven proceeds through that lifecycle up to and including the requested phase. It runs the goals it finds along the way. It does not invent work for a phase with no bound goals. This is why two projects can both run `mvn verify` and perform different checks.

```mermaid
flowchart TD
    A["mvn clean verify"] --> B["Clean lifecycle"]
    B --> C["clean"]
    C --> D["Default lifecycle"]
    D --> E["compile"]
    E --> F["test"]
    F --> G["package"]
    G --> H["verify"]
    H -.-> I["install"]
    I -.-> J["deploy"]
```
1. `mvn clean verify` asks for two phases, in the order written. Maven enters the `Clean lifecycle` first and reaches `clean`, where the clean plugin deletes the example project’s `target/` directory.
2. Maven then enters the `Default lifecycle`, which contains the phases that build and publish the project. The diagram leaves out intermediate phases that are not the focus of this lesson.
3. At `compile`, Maven makes the application’s compiled classes available. At `test`, it runs the unit tests; an earlier phase named `test-compile` compiles the test sources.
4. At `package`, Maven creates the distributable file, a JAR in this lesson. At `verify`, it runs any additional checks the project has bound there.
5. The dotted arrows show what `mvn clean verify` does **not** reach. `install` copies the artifact and its project descriptor into the local repository. `deploy` publishes them to the configured remote repository. Requesting `deploy` reaches both phases; requesting `verify` reaches neither.

You do not need to type `mvn compile test package` to get a JAR. `mvn package` already walks through `compile` and `test`. Conversely, `mvn verify` does not imply `clean`, because `clean` belongs to a different lifecycle. Maven also defines a `site` lifecycle for project documentation, separate from both.

Use `mvn test` while changing code if you need feedback from the unit tests, not a new archive. Use `mvn package` when the thing you want to inspect or run is the archive. Use `mvn clean verify` when you want all the checks configured through `verify` without relying on files from a previous build. Cleaning costs time because it discards build outputs that Maven could otherwise reuse; it does not discard downloaded libraries from your local repository.

**Key points**
- A phase selects where to stop; a plugin goal performs a specific action.
- Within one lifecycle, request the furthest phase you need.
- `clean` is separate from the phases that build, check, and publish your project.

## Build a Small Java Application

Create a Java application named `order-totals`. Its `totalCents` method takes a unit price in cents and a quantity. The command-line demo calls it with fixed values and prints the result. The example fits in one class so you can see which inputs each Maven goal uses without also having to learn a framework.

A Maven project describes itself in a *Project Object Model*, or POM, stored in `pom.xml`. The values `groupId`, `artifactId`, and `version` are its *coordinates*: together they identify this version of `com.example:order-totals`. The `jar` value is the project’s *packaging*, which tells Maven which kind of artifact to produce and which default goal bindings to use. The project adds one binding of its own: at `verify`, reject snapshot dependencies, including transitive and timestamped snapshots. `-SNAPSHOT` marks the base version of a snapshot. The rule also rejects a snapshot parent by default, if the project has one.

```mermaid
flowchart TD
    A["src/main/java"] --> B["target/classes"]
    C["src/test/java"] --> D["target/test-classes"]
    B --> D
    B --> E["Unit tests"]
    D --> E
    E --> F["JAR packaging"]
    B --> F
    F --> G["Release dependency check"]
```
1. The compiler reads `src/main/java` and puts the application classes in `target/classes`.
2. The test compiler reads `src/test/java` and writes to `target/test-classes`. It can see `target/classes`, so tests can refer to application types.
3. `Unit tests` use both sets of compiled classes and the JUnit library. When these tests fail, the normal build stops instead of continuing to `JAR packaging`.
4. `JAR packaging` takes application classes from `target/classes`, not test classes from `target/test-classes`. The arrow from `Unit tests` shows ordering, not a file copied into the JAR.
5. The `Release dependency check` runs after `JAR packaging`. It examines dependency versions, not the archive’s contents. The last arrow shows why an archive can exist even though verification fails.

Put this POM at the project root. Each plugin version is explicit so the example does not depend on the plugin versions supplied by a particular Maven installation.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
                             https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>order-totals</artifactId>
    <version>1.0.0</version>
    <packaging>jar</packaging>

    <properties>
        <maven.compiler.release>25</maven.compiler.release>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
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
                <artifactId>maven-clean-plugin</artifactId>
                <version>3.4.1</version>
            </plugin>
            <plugin>
                <artifactId>maven-resources-plugin</artifactId>
                <version>3.3.1</version>
            </plugin>
            <plugin>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.14.1</version>
            </plugin>
            <plugin>
                <artifactId>maven-surefire-plugin</artifactId>
                <version>3.5.4</version>
                <configuration>
                    <failIfNoTests>true</failIfNoTests>
                </configuration>
            </plugin>
            <plugin>
                <artifactId>maven-jar-plugin</artifactId>
                <version>3.4.2</version>
                <configuration>
                    <archive>
                        <manifest>
                            <mainClass>com.example.build.OrderTotals</mainClass>
                        </manifest>
                    </archive>
                </configuration>
            </plugin>
            <plugin>
                <artifactId>maven-enforcer-plugin</artifactId>
                <version>3.5.0</version>
                <executions>
                    <execution>
                        <id>no-snapshot-deps</id>
                        <phase>verify</phase>
                        <goals>
                            <goal>enforce</goal>
                        </goals>
                        <configuration>
                            <rules>
                                <requireReleaseDeps/>
                            </rules>
                        </configuration>
                    </execution>
                </executions>
            </plugin>
            <plugin>
                <artifactId>maven-install-plugin</artifactId>
                <version>3.1.2</version>
            </plugin>
            <plugin>
                <artifactId>maven-deploy-plugin</artifactId>
                <version>3.1.2</version>
            </plugin>
        </plugins>
    </build>
</project>
```

The `test` scope makes JUnit available to compile and run tests without making it a runtime requirement for the application. The JAR plugin writes the entry point into the archive’s *manifest*, a metadata file the Java launcher reads. With no runtime libraries to bundle, an ordinary JAR is enough for this application.

Save the application as `src/main/java/com/example/build/OrderTotals.java`:

```java
package com.example.build;

public final class OrderTotals {
    private OrderTotals() {
    }

    public static int totalCents(int unitPriceCents, int quantity) {
        return Math.multiplyExact(unitPriceCents, quantity);
    }

    public static void main(String[] arguments) {
        System.out.println(totalCents(125, 3));
    }
}
```

Save the tests as `src/test/java/com/example/build/OrderTotalsTest.java`:

```java
package com.example.build;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class OrderTotalsTest {
    @Test
    void calculatesTotalInCents() {
        assertEquals(375, OrderTotals.totalCents(125, 3));
    }

    @Test
    void rejectsTotalsOutsideTheIntegerRange() {
        assertThrows(ArithmeticException.class,
                () -> OrderTotals.totalCents(Integer.MAX_VALUE, 2));
    }
}
```

From the directory containing `pom.xml`, check which Java version Maven is using, then build and run the JAR:

```bash
mvn -v
mvn clean verify && java -jar target/order-totals-1.0.0.jar
```

For this example, `mvn -v` should report Java 25. The `maven.compiler.release` property tells the compiler which Java release to target; it does not install a JDK or change which one Maven uses. The `&&` starts the application only if Maven succeeds. The application prints `375`.

The `<execution>` entry is what puts the Enforcer plugin’s `enforce` goal at `verify`. By contrast, the POM only sets a version and configuration for Surefire, the plugin that runs the tests. The `jar` packaging already binds Surefire’s `test` goal, so there is no need to bind it a second time. Use `mvn package` if you want to see the point where the JAR exists but the extra check has not run.

**Key points**
- Packaging supplies default bindings; a plugin execution can add a goal at a chosen phase.
- `target/classes` and `target/test-classes` contain different outputs and serve different consumers.
- The JAR can be complete before `verify` determines whether the build passes.

## Under the Hood

When you enter `mvn clean verify`, the Maven launcher starts a Java process. Maven does not run `javac`, the tests, and the JAR tool straight from the shell command. It first builds a model of the project, then plans a series of plugin goal executions from that model. The difference matters when you are debugging a build that fails before it even prints a compiler goal.

```mermaid
sequenceDiagram
    participant Dev as Shell
    participant Cli as MavenCli
    participant Core as Maven core
    participant Res as Resolver
    participant Plug as Plugin runtime
    Dev->>Cli: mvn clean verify
    Cli->>Core: Pass execution request
    Core->>Core: Build project and plan
    loop Each goal until failure
        Core->>Res: Resolve artifacts as needed
        Res-->>Core: Return local files
        Core->>Plug: Execute configured Mojo
        Plug-->>Core: Return or signal failure
    end
    Core-->>Cli: Return build result
    Cli-->>Dev: Return status via the launcher, which exits with that code
```
1. `Shell` starts the Maven command. `MavenCli` parses the arguments, reads the settings, records `clean` and `verify` as the requested tasks, and determines which repository settings apply to this run. Maven core, not `MavenCli`, later works out that each task is a lifecycle phase rather than a plugin goal, and which lifecycle it belongs to.
2. `MavenCli` passes a `MavenExecutionRequest` to Maven core. `DefaultMaven`, the implementation of the `Maven` interface, coordinates the build. The `MavenSession` carries invocation state so Maven and its plugins operate in the same project and repository context.
3. `Maven core` builds the project model and then plans its execution. `DefaultProjectBuilder` uses Maven’s model builder, `DefaultModelBuilder`, to construct the *effective POM*: the project description after Maven applies defaults, inheritance, and any active conditional configuration. A `MavenProject` represents the project Maven will build. A different project might need repository access already at this step, for example to read a parent POM.
4. `Maven core` uses `DefaultLifecycleExecutionPlanCalculator` to work out which goals go in which order. Its plan contains `MojoExecution` entries: records of a plugin goal to run, including its execution ID and configuration. For example, the compiler binding produces an execution named `default-compile`, and the Enforcer entry in the example POM produces one named `no-snapshot-deps`.
5. For each eligible goal, Maven obtains required artifacts as needed. `Resolver` is Maven Resolver, whose `RepositorySystem` interface provides operations for resolving artifacts. It returns local files, either already available or fetched from a remote repository. Maven needs files for plugins as well as for application libraries. Resolution is shown as one step in the loop, but can also happen while Maven is preparing a plugin or building the project model.
6. `Plugin runtime` executes the configured goal. A *Mojo* is the Java object that implements a Maven goal; Maven’s `Mojo` interface defines `execute()`. `DefaultBuildPluginManager` coordinates running it, and `DefaultMavenPluginManager` supplies plugin loading and configuration support. Plugins load in their own class-loading spaces so, for example, a library the compiler plugin needs is not automatically a library your project can import.
7. `Plugin runtime` returns control to `Maven core` or reports failure. In this single-project build, goals run in order, so a failed goal prevents later goals from running. `Maven core` returns the result to `MavenCli`, which gives `Shell` a process exit code. A script should use that exit code rather than infer success from the presence of a file.

For this POM, the planned work starts with `clean:clean`. The default lifecycle then includes `resources:resources`, `compiler:compile`, `resources:testResources`, `compiler:testCompile`, `surefire:test`, and `jar:jar`, in that order. Finally, the project’s own binding runs `enforcer:enforce`. The notation `compiler:compile` uses the plugin’s short prefix on the left and the goal name on the right. The plan can skip past a phase that has no goal; there is no separate process to start just because Maven reached that phase.

Planning a goal is not compiling a file or running a test. When the compiler plugin executes, it invokes the Java compiler in the Maven JVM for this configuration. When Surefire executes, it normally launches a separate JVM for the tests. That JVM gets a *test classpath*, the list of locations from which it can load application classes, test classes, and libraries. JUnit finds and runs the test methods there. Surefire collects the results and writes reports under `target/surefire-reports/`.

Those process boundaries give you useful clues. If Maven cannot download a plugin, its Mojo may never start. If compilation fails, Surefire should not have started a test JVM. If Surefire reports a test failure, look at the test reports before investigating the JAR plugin. If Enforcer fails, the JAR plugin already ran, but neither `install` nor `deploy` has run.

### See It Yourself

Run a build with debug output, then write the effective POM to a file:

```bash
mvn -X clean verify
mvn help:effective-pom -Doutput=target/effective-pom.xml
```

In the build log, find `default-compile`, `default-test`, and `no-snapshot-deps` in that order. In `target/effective-pom.xml`, look for `maven-surefire-plugin` and compare the executions Maven supplies with the Enforcer execution you wrote. Open `target/surefire-reports/` to see the test results separately from Maven’s build log. Debug output is useful on your own machine; review it for internal paths and configuration before sharing it.

**Key points**
- Maven builds the effective project model and execution plan before running the planned goals.
- A `MojoExecution` is a plan entry; a `Mojo` is the object that does the work.
- Compilation and tests can run in different JVMs even though you launched one Maven command.

## Repositories and Production Failures

Maven’s *local repository* is usually `~/.m2/repository`. It serves two purposes: it caches artifacts downloaded from remote repositories, and it holds artifacts installed by builds on your machine. It is not `target/`. `mvn clean` removes project output but leaves the local repository alone. For this example, `mvn install` adds the JAR and POM under `com/example/order-totals/1.0.0/` in the local repository. Another project on the same machine can then request those coordinates.

A *remote repository* is a separately configured artifact source, distinct from Maven’s local repository. It is usually accessed over HTTPS, but it can also use a `file:` URL. Maven Central is the default public remote for Maven dependencies and plugins. A company may put Nexus or Artifactory in front of public repositories and combine that access with its own private releases. A *proxy repository* fetches and caches files from another repository. A *hosted repository* holds files published into it. A *group repository*, called a virtual repository in Artifactory, gives clients one address for several such stores.

```mermaid
flowchart TD
    A["Maven Resolver"] --> B["Local repository"]
    B -->|usable local file| C["Return local file"]
    B -->|remote lookup needed| D["Company group repository"]
    D -->|private artifact| E["Hosted company repository"]
    D -->|public artifact| F["Central proxy"]
    F -->|upstream lookup needed| G["Maven Central"]
```
1. `Maven Resolver` checks the `Local repository` for the requested artifact in the context of this build’s repository configuration.
2. If a suitable copy is available, `Return local file` means the build can use it without downloading that artifact again.
3. If a remote lookup is needed, this build asks the `Company group repository`, the entry point configured in Maven settings.
4. A private artifact such as a published `order-totals` release can come from the `Hosted company repository`.
5. A public artifact such as JUnit can come through the `Central proxy`. The proxy can serve its own cached copy or request the file from `Maven Central` if it needs to go upstream. A successful download is stored in the worker’s `Local repository` for use by Maven.

A *mirror* is Maven’s configuration for replacing a remote repository URL with another one. Put the following in `~/.m2/settings.xml`, substituting your company’s actual repository URL and IDs. The example assumes the company group requires authentication and accepts a token in the password field.

```xml
<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0">
    <mirrors>
        <mirror>
            <id>company-maven</id>
            <mirrorOf>*</mirrorOf>
            <url>https://maven.example.com/repository/maven-public/</url>
        </mirror>
    </mirrors>
    <servers>
        <server>
            <id>company-maven</id>
            <username>${env.COMPANY_MAVEN_READ_USER}</username>
            <password>${env.COMPANY_MAVEN_READ_TOKEN}</password>
        </server>
        <server>
            <id>company-releases</id>
            <username>${env.COMPANY_MAVEN_PUBLISH_USER}</username>
            <password>${env.COMPANY_MAVEN_PUBLISH_TOKEN}</password>
        </server>
    </servers>
</settings>
```

The read credentials match the mirror’s ID, `company-maven`, not the original repository ID `central` and not the hostname. The wildcard sends configured remote reads, including plugin lookups, through the company endpoint. It does not tell Maven to upload to that endpoint. Keep credentials out of `pom.xml`; a POM can be shared in source control and published with the artifact. Give ordinary build jobs read access and make the publish credentials available only to authorized publishing jobs.

A shared endpoint gives the company one place to manage access and cache downloads. It also gives builds a common point of failure. When many fresh CI workers start at once, they may all need the same plugins and libraries. A proxy outage, slow upstream lookups, or an overloaded company server can stall builds before any Java compilation starts. A warm laptop cache can hide the problem. To reproduce a fresh worker’s view without deleting your usual local repository, build with a temporary one:

```bash
fresh_repo="$(mktemp -d)"
mvn -B -Dmaven.repo.local="$fresh_repo" clean verify
```

`-B` runs Maven in non-interactive batch mode. Put the temporary repository outside `target/` so the clean goal does not remove it. This build answers a specific question: can this worker, with these settings, fetch everything it needs from scratch? It costs more network traffic than a warm build, so use it to diagnose repository differences, not as the default for every job.

If the request returns `401`, check which server ID Maven matched and whether the credential is present and accepted. For `403`, check the account’s access to the requested repository or operation. For a missing artifact, verify its coordinates, that the intended repository actually contains it, and that the company group includes that repository. A successful `mvn install` on your own machine proves none of those remote conditions.

**Key points**
- The local repository is both a download cache and a destination for local installs.
- A company mirror controls remote reads; its ID selects the read credentials in `settings.xml`.
- A fresh local repository helps distinguish a working remote setup from a warm cache.

## What the Maven Lifecycle Is NOT

### A Goal Is Not a Phase

Suppose you want to prove that the current sources pass their unit tests. Running the Surefire goal directly looks precise, but that goal expects compiled application and test classes. It does not walk through the phases that create them.

```bash
mvn clean surefire:test  # Wrong: deletes the compiled tests, then calls Surefire directly.
```

With `failIfNoTests` set in this POM, finding no tests is a failure. Without the preceding `clean`, calling the goal directly can be more misleading: it can find old test classes under `target/test-classes` and give you a result for code you have already changed.

```bash
mvn clean test  # Right: reaches compile and test-compile before running Surefire.
```

Direct goal invocation is useful when the goal itself is the task, as with `help:effective-pom`. When an action needs outputs from earlier phases, ask for the phase that includes those prerequisites.

### A JAR Is Not a Passing Build

A script that checks only for an archive cannot tell whether it is left over from yesterday, whether tests ran, or whether a check after packaging passed.

```bash
test -f target/order-totals-1.0.0.jar  # Wrong: proves only that a file exists.
```

Require Maven to pass before treating the file as an output ready for the next step:

```bash
mvn -B clean verify && test -f target/order-totals-1.0.0.jar  # Right: gate on the build result first.
```

Here `clean` removes old outputs, but it cannot prevent a late failure from leaving a *new* JAR in `target/`. If the release dependency check fails, the file test must not substitute for Maven’s failure exit code.

### A Local Install Is Not Publication

`mvn install` is useful when a second local project needs to consume your changes. It is not a way to hand your change to CI or a teammate. A release published to a shared repository can be downloaded independently of the machine that built it.

```mermaid
flowchart TD
    A["Built JAR and POM"] -->|install phase| B["Builder local repository"]
    B --> C["Another build on the same machine"]
    A -->|deploy phase| D["Company release repository"]
    D --> E["Teammate or CI build"]
```
1. `Built JAR and POM` are the files Maven makes available to other builds. In the `install phase`, Maven copies them to the `Builder local repository`.
2. `Another build on the same machine` can resolve the installed coordinates if it uses that local repository. Nothing in this path sends the files to a colleague.
3. The `deploy phase` publishes the files to the `Company release repository`. Although the arrows show two destinations, `mvn deploy` reaches `install` first because both phases belong to the default lifecycle.
4. `Teammate or CI build` can request the release through its configured read endpoint, provided that endpoint exposes the company release repository and the client has permission to read it.

For a local consumer, run `mvn install` in `order-totals`. For an approved release, configure the write destination. Add this fragment directly under `<project>` in `pom.xml`, replacing the example URL with your release upload endpoint:

```xml
<distributionManagement>
    <repository>
        <id>company-releases</id>
        <url>https://maven.example.com/repository/maven-releases/</url>
    </repository>
</distributionManagement>
```

The upload uses the `company-releases` server entry in `settings.xml`. The read group URL and the write repository URL have different jobs. Maven’s `deploy` phase publishes build files; it does not start a JVM on a server or roll the service out to users.

**Key points**
- Use `mvn test` to reach the compilation phases before running unit tests. Use `mvn clean test` when you need to discard previous build outputs first.
- Trust Maven’s exit code, not the presence of a JAR.
- `install` serves local consumers; `deploy` publishes to a remote repository.

## Putting It All Together

Choose your command by asking who needs the result and what they need to trust about it. While changing `OrderTotals`, you need a fast answer from the unit tests. When CI checks the change, it needs a build that starts without old outputs and runs the release dependency rule. Only a publishing job needs permission to create a new version in the company repository.

```mermaid
flowchart TD
    A["OrderTotals change"] --> B["mvn test"]
    B -->|ready for CI| C["mvn -B clean verify"]
    C -->|fails| D["Fix the build"]
    C -->|passes| E["Check release approval"]
    E -->|ordinary change| F["Keep build unpublished"]
    E -->|approved release| G["mvn -B clean deploy"]
```
1. For an `OrderTotals change`, run `mvn test` while working. It reaches the unit tests without needing to package or publish the application.
2. Once the change is ready for CI, `mvn -B clean verify` starts without old build output and runs through the project’s verification check.
3. If CI fails, `Fix the build`: follow the first failed goal to the relevant compiler output, test report, verification error, or repository error. Do not promote the JAR left by the failed build.
4. If CI passes, `Check release approval`. For an ordinary change, `Keep build unpublished`: you have a useful validation result without creating a release version in the shared repository.
5. For an approved release, `mvn -B clean deploy` runs the checks again in the publishing job, installs locally, and uploads. It needs the write destination and publish credentials configured earlier.

Run the validation command in ordinary CI:

```bash
mvn -B clean verify
```

Run the publication command only in the authorized release job, with a release version that is available to publish:

```bash
mvn -B clean deploy
```

You do not need a separate `mvn verify` immediately before `mvn deploy` in the same job. The `deploy` phase already reaches `verify`, so the build that publishes also runs the checks. If an upload fails partway through, inspect the repository before retrying. A server can accept some files before a later upload fails, and a repository configured to reject overwrites may not accept a blind retry of the same release.

For this lesson’s application, the practical rule is simple: `test` answers whether the unit tests pass, `package` gives you the JAR, and `verify` answers whether all configured build checks pass. Use `install` only when another local build needs the artifact, and use `deploy` only when you intend to publish it.

**Key points**
- Use `mvn -B clean verify` as the ordinary CI gate when you do not intend to publish.
- An approved `deploy` invocation runs verification before uploading.
- Keep publication explicit: it changes shared repository state that other builds depend on.
