# Multi-Module Maven Projects

You change `pricing-core` to reject an order with zero items. The checkout application uses that library, so you build `checkout-app` to check the change. The build passes, but the application still accepts zero items.

You built the application against yesterday’s JAR, an archive containing the library’s compiled classes. Maven found it in your local repository, the store on your machine for downloaded and locally installed build artifacts. The new library source was one directory away, but that directory was not part of the build you ran.

You add a root POM, Maven’s XML project descriptor, that lists both projects. From the root, one command builds the new library first and gives that build’s output to the application. Neither project needs a copy of the library installed by an earlier command.

The useful question is not how to move both projects into one directory. It is how to tell Maven which projects to build together, which settings they share, and which outputs must be ready before another project can compile.

**A multi-module Maven project uses a root POM to collect related Maven projects so one invocation can build them in dependency order.**

## Three Relationships in One Build

A POM identifies a project by its `groupId`, `artifactId`, and `version`. These three values are its main coordinates: `com.example:pricing-core:1.0.0-SNAPSHOT` identifies the library in this lesson. `SNAPSHOT` marks a development version whose contents can change without changing that version string. A directory name helps Maven locate a POM; a dependency’s coordinates tell Maven which artifact to resolve. The two names can match, but Maven does not infer one from the other.

**Aggregation** answers “Which projects do I want Maven to collect from here?” A POM does that with `<modules>`. Each entry points to a module location relative to the POM that lists it. Maven calls the collection of projects it builds together, and the machinery that orders and builds them, the *reactor*.

**Inheritance** answers “Where does this project get its shared settings?” A child declares a `<parent>`. The child can inherit values such as its group, version, and compiler configuration. A POM can inherit from a parent that does not list it, and an aggregator can list projects that do not inherit from it. Here, `checkout-build` serves both roles so there is one place to change shared build settings.

**A dependency** answers “Which artifact does this project need?” `checkout-app` declares a dependency on `pricing-core` because its Java code calls the library. Neither sharing a parent nor appearing in the same `<modules>` list makes that library available to the Java compiler.

```mermaid
flowchart LR
    Root["checkout-build"]
    App["checkout-app"]
    Core["pricing-core"]
    Root -->|"lists"| App
    Root -->|"lists"| Core
    App -->|"inherits from"| Root
    Core -->|"inherits from"| Root
    App -->|"depends on"| Core
```
1. `checkout-build` lists `checkout-app`, so a build started at the root discovers the application POM.
2. `checkout-build` lists `pricing-core`, so the same invocation discovers the library POM.
3. `checkout-app` inherits from `checkout-build`, so it gets shared values such as the Java release.
4. `pricing-core` inherits from `checkout-build` for the same reason. That does not make either child a dependency of the other.
5. `checkout-app` depends on `pricing-core`, so Maven has both a reason to put the library on the application’s compile classpath and a reason to build the library first. The classpath is the set of locations Java searches for classes.

It helps to read each arrow as a different verb. The root *lists* the application, but does not call it. The application *inherits from* the root, but does not link to it as a Java library. The application *depends on* pricing, which is the relationship that matters when the compiler encounters a reference to `PriceCalculator`.

Use this layout when changes to related artifacts need to be verified together. If two services share only compiler settings and rarely need coordinated changes, publishing or reusing a common parent can be enough. A larger reactor makes a full build cost more, and grouping projects that do not change together gives you little in return.

**Key points**
- `<modules>` discovers projects; `<parent>` shares settings; `<dependencies>` supplies artifacts.
- Maven locates module POMs by path but matches dependencies by coordinates.
- One POM can aggregate projects and be their parent, but the two roles are independent.

## Build a Checkout Application

Create a root directory with the three POMs and two Java source files shown here. Use Java 25 and Maven 3.9 or later. Run `mvn -version` first to check which JDK Maven itself uses; it need not be the one you get when you type `java`.

The root `pom.xml` puts `checkout-app` first on purpose. That order makes it easy to see that the dependency, not the written list, determines which child builds first. The root uses `pom` packaging, so it does not produce an application or library JAR.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>checkout-build</artifactId>
    <version>1.0.0-SNAPSHOT</version>
    <packaging>pom</packaging> <!-- The root has no Java JAR to build. -->

    <modules>
        <module>checkout-app</module>
        <module>pricing-core</module>
    </modules>

    <properties>
        <maven.compiler.release>25</maven.compiler.release>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    </properties>

    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.14.1</version>
            </plugin>
        </plugins>
    </build>
</project>
```

In `pricing-core/pom.xml`, `<relativePath>` points at the root parent. The child inherits the group and version and supplies its own artifact ID. Its packaging defaults to `jar`.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>com.example</groupId>
        <artifactId>checkout-build</artifactId>
        <version>1.0.0-SNAPSHOT</version>
        <relativePath>../pom.xml</relativePath>
    </parent>
    <artifactId>pricing-core</artifactId>
</project>
```

In `checkout-app/pom.xml`, the dependency uses `${project.version}`, which Maven replaces with the application’s effective version. This works because the two artifacts deliberately use the same version. If they start releasing independently, give the application an explicit way to choose its pricing version instead of assuming it matches its own.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>com.example</groupId>
        <artifactId>checkout-build</artifactId>
        <version>1.0.0-SNAPSHOT</version>
        <relativePath>../pom.xml</relativePath>
    </parent>
    <artifactId>checkout-app</artifactId>

    <dependencies>
        <dependency>
            <groupId>com.example</groupId>
            <artifactId>pricing-core</artifactId> <!-- Adds the real dependency. -->
            <version>${project.version}</version>
        </dependency>
    </dependencies>
</project>
```

Put the quantity rule in `pricing-core/src/main/java/com/example/pricing/PriceCalculator.java`. The library owns the rule so a second caller gets the same behavior. The calculation takes integer cents, and `Math.multiplyExact` throws if the result would overflow a `long`.

```java
package com.example.pricing;

public final class PriceCalculator {
    public long subtotalInCents(long unitPriceInCents, int quantity) {
        if (unitPriceInCents < 0 || quantity < 1) {
            throw new IllegalArgumentException(
                    "Unit price must be non-negative and quantity must be positive");
        }
        return Math.multiplyExact(unitPriceInCents, quantity);
    }
}
```

Put the entry point in `checkout-app/src/main/java/com/example/checkout/CheckoutApplication.java`. It receives the calculator through its constructor. The application chooses what to print; it does not own the pricing rule.

```java
package com.example.checkout;

import com.example.pricing.PriceCalculator;
import java.util.Objects;

public final class CheckoutApplication {
    private final PriceCalculator priceCalculator;

    public CheckoutApplication(PriceCalculator priceCalculator) {
        this.priceCalculator = Objects.requireNonNull(priceCalculator, "priceCalculator");
    }

    public void printSubtotal(long unitPriceInCents, int quantity) {
        long subtotal = priceCalculator.subtotalInCents(unitPriceInCents, quantity);
        System.out.println("Subtotal: " + subtotal + " cents");
    }

    public static void main(String[] args) {
        var application = new CheckoutApplication(new PriceCalculator());
        application.printSubtotal(1_299L, 2);
    }
}
```

From the root, run the build and then start Java with both JARs on the runtime classpath. `clean` removes the previous build output. `verify` runs the regular build through `package` and any checks configured up through `verify`. The following classpath uses `:` as the separator on macOS and Linux; use `;` on Windows.

```bash
mvn clean verify

java -cp "checkout-app/target/checkout-app-1.0.0-SNAPSHOT.jar:pricing-core/target/pricing-core-1.0.0-SNAPSHOT.jar" \
  com.example.checkout.CheckoutApplication
```

```text
Subtotal: 2598 cents
```

```mermaid
flowchart LR
    Run["Java launcher"]
    App["CheckoutApplication"]
    Calc["PriceCalculator"]
    Terminal["Terminal"]
    Run -->|"starts"| App
    App -->|"passes 1299 cents and 2 items"| Calc
    Calc -->|"returns 2598 cents"| App
    App -->|"prints subtotal"| Terminal
```
1. The `Java launcher` starts `CheckoutApplication` by loading its class from the application JAR and invoking `main`.
2. `CheckoutApplication` passes 1,299 cents and a quantity of two to `PriceCalculator`, which Java loads from the library JAR.
3. `PriceCalculator` validates the inputs, multiplies them, and returns 2,598 cents to `CheckoutApplication`.
4. `CheckoutApplication` prints the subtotal to the `Terminal`; the pricing library never handles output.

The two commands prove different things. Maven proves the application can compile and package against the library built from this checkout. The Java command proves both artifacts are present when the application runs. A normal application JAR here contains its own classes, not the contents of its dependency JARs.

**Key points**
- Put common compiler settings in the parent, but declare the pricing dependency in the application.
- `mvn clean verify` from the root produces both JARs without installing either one.
- A Maven compile dependency is not a promise that the library is bundled into the application JAR.

## Under the Hood

Run `mvn -pl checkout-app -am clean verify` from the root. `-pl` selects projects from the reactor. `-am`, short for “also make,” adds reactor projects that the selection needs. There are two distinct operations to follow: Maven first decides *what runs and in what order*, then it resolves the actual files each build step needs.

```mermaid
sequenceDiagram
    participant Run as DefaultMaven
    participant Graph as Graph builder
    participant Build as Lifecycle
    participant Resolve as Maven Resolver
    participant Reader as ReactorReader
    Run->>Graph: Build and select project graph
    Graph-->>Run: Return ordered projects
    Run->>Build: Run clean and verify
    Build->>Build: Run parent phases
    Build->>Build: Package pricing-core
    Build->>Resolve: Resolve pricing-core for checkout
    Resolve->>Reader: Request matching JAR
    Reader-->>Resolve: Supply reactor JAR
    Resolve-->>Build: Return compile dependency
    Build->>Build: Package checkout-app
```
1. `DefaultMaven` asks the `Graph builder` to discover projects from the starting POM and apply the reactor selection.
2. The `Graph builder` returns the graph and its sorted selection to `DefaultMaven`: the parent, then `pricing-core`, then `checkout-app`.
3. `DefaultMaven` hands the selected projects and requested phases to the `Lifecycle` machinery.
4. `Lifecycle` runs the parent’s applicable work. The parent has `pom` packaging, so there is no Java JAR to produce.
5. `Lifecycle` compiles and packages `pricing-core` and completes its requested phases before starting the dependent application.
6. As it prepares build steps for `checkout-app` that need the compile classpath, `Lifecycle` asks `Maven Resolver` for the declared library.
7. `Maven Resolver` asks `ReactorReader` whether this build can supply the matching `pricing-core` JAR.
8. `ReactorReader` makes the packaged reactor artifact available because the coordinates match and the library has already been packaged.
9. `Maven Resolver` returns the resolved dependency to `Lifecycle`, so the compiler can use the library’s classes.
10. `Lifecycle` compiles and packages `checkout-app`, then completes its requested verification work.

### Before Any Java Compiles

In Maven 3.9, `MavenCli` turns the command-line arguments into a `MavenExecutionRequest`. `DefaultMaven` executes that request and sets up a `MavenSession`, which holds the state for this invocation. Starting at the root, `DefaultGraphBuilder` uses `ProjectBuilder` to build `MavenProject` instances. A project's *effective POM* is its configuration after Maven has applied inputs such as inheritance and property values. Maven needs that configuration, not just the raw XML, to know which coordinates the child actually requests.

`ProjectSorter` builds a directed graph: each project is a node, and a prerequisite relationship connects two nodes. Maven can then produce a *topological order*, a list in which prerequisites appear before the projects that need them. In this example, inheritance puts the parent before both children, and the application’s dependency puts the library before the application. The children’s order in `<modules>` does not override either relationship. Module order can help settle the order of otherwise unrelated projects; it does not establish a prerequisite.

Selection works on the discovered graph. `-pl checkout-app` names the target; `-am` follows that target’s prerequisite relationships within the reactor. Because `pricing-core` is discoverable and its coordinates match the dependency, it is added. `-am` does not search the file system for other source trees or build a different version just because the artifact ID looks right.

### While the Build Runs

A *lifecycle phase* is a named point in Maven’s build, such as `compile`, `package`, or `verify`. A *goal* is an action supplied by a plugin. `LifecycleStarter` coordinates the requested phases and sends the work to a reactor builder. With no `-T` option, the `SingleThreadedBuilder` runs the selected projects sequentially. `LifecycleModuleBuilder` coordinates work for an individual project, and `MojoExecutor` executes the goals bound to its phases. For a `jar` project, that includes the compiler goal at `compile` and a JAR-producing goal at `package`.

Scheduling and resolution are separate for a reason. A graph edge can say that `pricing-core` must finish first, but the compiler needs a file it can read. `ReactorReader` implements Maven Resolver’s `WorkspaceReader` interface. Its `findArtifact` method is one place where a request for an artifact can turn into a file supplied by the current workspace. In this `verify` build, the library has reached `package` before the application needs it, so checkout can compile against the result of the current invocation.

That explains why you do not need `install` between modules. The reactor can supply its own artifacts. For a dependency the workspace does not supply, Resolver can use the configured local and remote repositories. `install` makes a project’s artifacts available in the local repository to **later, separate invocations**; it is not the mechanism that connects the two projects in this build.

### See It Yourself

First, request `validate`, an early phase that does not compile this example. Look for `Reactor Build Order`: `pricing-core` appears ahead of `checkout-app` even though the root lists them the other way around. Then run the real build with a fresh local repository. With access to the repositories Maven needs for its plugins and their dependencies, the second command should build both projects without a preinstalled pricing JAR.

```bash
mvn -pl checkout-app -am validate

proof_repo="$(mktemp -d)"
mvn "-Dmaven.repo.local=$proof_repo" -pl checkout-app -am clean verify
```

To watch the artifact handoff in a debugger attached to the Maven JVM, set a breakpoint in `org.apache.maven.ReactorReader.findArtifact`. Look for the request for the `com.example:pricing-core` JAR and inspect the file returned for it. Maven may make other artifact requests first; the pricing request during the checkout build is the one that demonstrates the handoff.

**Key points**
- Maven builds the effective project models and sorts their dependency graph before compiling Java.
- `-pl` selects from the reactor; `-am` adds prerequisites already discoverable in that reactor.
- Reactor order makes the artifact ready; `ReactorReader` makes it available to dependency resolution.

## Where Reactor Builds Fail

### A Child Build Uses Yesterday’s Library

These commands can both compile checkout code, but they do not start from the same POM. For a change involving both modules, they are not interchangeable.

```bash
mvn -f checkout-app/pom.xml clean verify  # Wrong for a coordinated change: starts at the child.
mvn -pl checkout-app -am clean verify    # Right from the root: includes reactor prerequisites.
```

The first command can read `../pom.xml` as the child’s parent, but reading a parent for inheritance does not start aggregation from that parent. The app may resolve an older `1.0.0-SNAPSHOT` artifact without ever touching the sibling source. On a clean build agent with no matching artifact in any configured repository, the same command fails at dependency resolution instead.

```mermaid
flowchart TD
    Pick["Build checkout-app"]
    Child["Child POM only"]
    Root["Root reactor with -am"]
    Repo["Matching repository artifact"]
    Core["pricing-core from this checkout"]
    Missing["Resolution fails"]
    Compile["checkout-app compile"]
    Pick -->|"start at child"| Child
    Pick -->|"start at root"| Root
    Child -->|"artifact found"| Repo
    Child -->|"artifact unavailable"| Missing
    Root -->|"build prerequisite"| Core
    Repo --> Compile
    Core --> Compile
```
1. `Build checkout-app` takes the `Child POM only` path when you pass the application POM with `-f`.
2. `Build checkout-app` takes the `Root reactor with -am` path when you start at the root and select the application with its prerequisites.
3. `Child POM only` can use a `Matching repository artifact`. Matching coordinates alone do not prove it came from your current source.
4. If that artifact is unavailable to `Child POM only`, `Resolution fails` before the application can compile.
5. `Root reactor with -am` builds `pricing-core from this checkout`, because the project is listed and its coordinates match the declared dependency.
6. A `Matching repository artifact` gives `checkout-app compile` a library to use. The build can pass without exercising the new library code.
7. `pricing-core from this checkout` gives `checkout-app compile` the library produced by this build.

A root invocation is necessary here, but it cannot repair mismatched coordinates. If `checkout-app` asks for a different pricing version than the one the reactor builds, Maven may resolve that requested version from a repository. Check the effective coordinates before treating a successful reactor build as proof that the app used the intended library.

### Parallel Builds Expose Shared State

Maven can schedule independent modules on multiple reactor workers. It still waits for prerequisites, so adding workers does not make `checkout-app` and `pricing-core` compile side by side in this example.

```bash
mvn -T 2 clean verify  # Try two reactor workers when the graph has independent branches.
```

Before enabling this on a larger build, check where modules write files and how their integration tests start services. Two independent modules writing generated files to one shared directory can overwrite each other; one module’s cleanup can remove files the other is still using. Keep generated output in the module’s own `target` directory. Likewise, if two test suites both assume port `8080` is free, parallel scheduling can turn two passing suites into an intermittent failure.

Even when modules do not share files or ports, overlapping compilers and test JVMs can exhaust a build agent’s memory. Measure elapsed time and peak memory on the agents you actually use. More reactor workers help only when there is independent work and the machine has room to run it.

### A Dependency Cycle Has No First Project

Suppose `pricing-core` starts importing an application type to learn where to publish a subtotal. Adding a dependency back to `checkout-app` would make each project wait for the other. Maven rejects a project dependency cycle while building the graph; moving lines in `<modules>` cannot fix it.

```mermaid
flowchart LR
    App["checkout-app"]
    Core["pricing-core"]
    App -->|"keep: calls pricing"| Core
    Core -->|"remove: calls checkout"| App
```
1. Keep the `checkout-app` dependency on `pricing-core`: the application needs the price calculation.
2. Remove the proposed `pricing-core` dependency on `checkout-app`: otherwise each project would have to build before the other.
3. Let `checkout-app` receive the subtotal from `pricing-core` and decide what to do with it, as `printSubtotal` does.

If two artifacts keep needing each other’s implementation details, question the split. Keeping closely related code in one artifact, with separate Java packages where useful, is often simpler than creating another module just to make the graph sort.

**Key points**
- Use the root plus `-pl` and `-am` to verify coordinated changes; a child-only build can hide stale artifacts.
- Turn on reactor parallelism only after checking output paths, test resources, and build-agent capacity.
- Fix a dependency cycle by changing which project owns or calls the code, not by reordering `<modules>`.

## What a Multi-Module Maven Project Is NOT

```mermaid
flowchart LR
    Module["Module in the reactor"]
    Dep["Dependency declaration"]
    Access["Java access rules"]
    Deploy["Deployment configuration"]
    Module -->|"does not add"| Dep
    Module -->|"does not replace"| Access
    Module -->|"does not define"| Deploy
```
1. A `Module in the reactor` does not automatically add a `Dependency declaration` to its neighbors. A consumer gets the library through its effective dependency graph, not through reactor membership. Declare libraries your code uses directly rather than relying on a transitive dependency.
2. A `Module in the reactor` does not replace `Java access rules`. What a Java caller can access depends on Java’s visibility rules and how the code is loaded.
3. A `Module in the reactor` does not define `Deployment configuration`. You still decide which artifacts are shipped and which processes run them.

### Not a Dependency You Get for Free

`<dependencyManagement>` supplies defaults for dependency declarations. A common mistake is to replace the application's `<dependencies>` block with the following POM fragment, expecting the Java import of `PriceCalculator` to keep working.

```xml
<dependencyManagement>
    <dependencies>
        <dependency>
            <groupId>com.example</groupId>
            <artifactId>pricing-core</artifactId>
            <version>${project.version}</version> <!-- Wrong on its own: only manages the version. -->
        </dependency>
    </dependencies>
</dependencyManagement>
```

That fragment does not add pricing to the compile classpath. It also does not create a dependency edge for reactor sorting. If the version is managed in the application POM or inherited from the parent, add this separate declaration in `checkout-app`:

```xml
<dependencies>
    <dependency>
        <groupId>com.example</groupId>
        <artifactId>pricing-core</artifactId> <!-- Right: declares that checkout uses pricing. -->
    </dependency>
</dependencies>
```

The short declaration works only when a matching managed version is present. The full example uses an explicit version instead, which keeps the relationship visible in one place.

### Not a Java Module

A Maven module is a project with a POM. A Java module, in the Java Platform Module System, is a unit with declared requirements and exported packages, typically described in `module-info.java`. The example uses neither a Java module descriptor nor the Java module path. It runs both JARs on the classpath.

Maven can keep a library off a consumer’s compile classpath by leaving it out of the resolved dependencies. That is useful, but once the JAR is on the classpath, a Maven directory boundary does not hide its public types. Use Java visibility to keep implementation details out of the API. Do not split an artifact expecting the split itself to enforce access.

### Not a Deployment or Release Plan

`pricing-core` produces a JAR, but there is no pricing process to deploy. The checkout process loads both JARs. You can also use Maven to build several independently deployed applications in one reactor, but their process boundaries come from how you package and run them, not from `<modules>`.

Releasing artifacts together is a separate decision. The shared version in this lesson is convenient because checkout and pricing change together. If another application needs to adopt pricing changes on its own schedule, it should select a published pricing version deliberately. A shared source tree does not make every consumer ready for every change.

**Key points**
- Dependency management sets defaults; an actual declaration adds the dependency.
- Maven project boundaries do not replace Java visibility or package exports.
- Building artifacts together does not require deploying or releasing them together.

## Putting It All Together

Choose the command based on what your change could break. When editing only checkout, build the application and its prerequisites. When editing pricing, a parent setting, or a dependency declaration, build the full reactor before merging. That includes consumers you may not think to select by hand as the repository grows.

```mermaid
flowchart TD
    Change["Change to verify"]
    Focus["Focused checkout build"]
    Full["Full root build"]
    Smoke["Run the checkout application"]
    Change -->|"checkout-only edit"| Focus
    Change -->|"shared code or build edit"| Full
    Focus -->|"if runtime wiring changes"| Smoke
    Full -->|"if runtime wiring changes"| Smoke
```
1. `Change to verify` goes to the `Focused checkout build` for a checkout-only edit. Maven builds the application and the prerequisites selected by `-am`.
2. `Change to verify` goes to the `Full root build` for a shared code or build edit. Maven builds all listed projects and runs the checks that each has configured.
3. After the `Focused checkout build`, `Run the checkout application` if you changed how checkout finds or calls pricing at runtime. That checks the launched classpath as well as the build.
4. After the `Full root build`, `Run the checkout application` for the same kind of runtime change. A full reactor does not substitute for actually starting an application.

From the root, use the first command for focused local feedback and the second for the full build in continuous integration, where `-B` enables non-interactive batch mode.

```bash
mvn -pl checkout-app -am clean verify
mvn -B clean verify
```

Save `install` for cases where another local build really needs to consume an artifact after this Maven process exits. If you routinely install sibling modules to get a coordinated build working, check the starting POM, project selection, and dependency coordinates first. The goal is to build from the source you have, not from whatever JAR your machine happens to remember.

**Key points**
- Use a focused reactor build for fast feedback and a full root build for changes with shared impact.
- Test the launched application when runtime packaging or classpath wiring changes.
- Design the dependency graph so a fresh checkout can verify itself without locally installed copies of its own modules.
