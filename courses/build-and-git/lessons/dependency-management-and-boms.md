# Dependency Management and BOMs

The `orders-api` team upgrades Spring Boot to `4.2.0` and runs the test suite. The database tests pass on a developer’s laptop. In CI, an integration test fails with `NoSuchMethodError`, which means Java loaded a class but could not find the method that another class was compiled to call.

The team finds two routes to the same library. The application lists it directly with an old version. Spring Boot’s database starter, a dependency that brings in a set of libraries for database access, reaches a newer version through another library. A dependency reached through another dependency is called a transitive dependency.

Their first fix is to change the old version in `orders-api`. That gets CI green, but it does nothing for `billing-api`, where the same version is written again. The question is no longer “Which version fixes this test?” It is “Where do we record the versions these services should resolve?”

The team puts the shared rules in a Maven bill of materials, or BOM. Each service imports the BOM, declares the libraries it actually uses, and checks what Maven selected. The version rules now have one owner, while the two services can still have different dependencies.

**A Maven BOM is a POM published to share dependency-management rules so consumers can select consistent versions without adding the libraries listed in the BOM.**

## Separate What You Use from Which Version You Use

A Project Object Model, or POM, is Maven’s description of a project. In `pom.xml`, `<dependencies>` and `<dependencyManagement>` answer different questions. `<dependencies>` says which dependencies the project requests directly. `<dependencyManagement>` supplies rules for matching dependencies if the project encounters them. Version is the rule you will use most often.

```mermaid
flowchart TD
    Import["BOM import"] --> Rules["Managed version rules"]
    Declaration["Dependency declaration"] --> Graph["Dependency graph"]
    Rules --> Graph
    Graph --> Selection["Selected dependencies"]
```

1. `BOM import` brings rules from another POM into `Managed version rules`; it does not request the libraries in that POM.
2. `Dependency declaration` supplies a root request to `Dependency graph`, the structure Maven follows from direct dependencies to their transitive dependencies.
3. `Managed version rules` supply versions for matching declarations that omit a version and can control matching transitive requests as Maven builds `Dependency graph`.
4. Maven resolves conflicts and applies scope rules to produce `Selected dependencies`, the libraries available to a particular phase such as compilation or testing.

Take PostgreSQL access. An application can use PostgreSQL through Spring Data JPA and still need two distinct declarations: the Spring Boot data JPA starter and the PostgreSQL JDBC driver. The starter provides the persistence stack; the driver lets Java Database Connectivity, JDBC, communicate with PostgreSQL. Knowing a compatible driver version does not mean Maven knows you want the driver.

This fragment belongs inside `<project>`. It imports Spring Boot’s version rules and requests the two dependencies the application needs:

```xml
<dependencyManagement>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-dependencies</artifactId>
            <version>4.2.0</version>
            <type>pom</type>
            <scope>import</scope>
        </dependency>
    </dependencies>
</dependencyManagement>

<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-data-jpa</artifactId>
    </dependency>
    <dependency>
        <groupId>org.postgresql</groupId>
        <artifactId>postgresql</artifactId>
        <scope>runtime</scope>
    </dependency>
</dependencies>
```

The combination of `<type>pom</type>` and `<scope>import</scope>` inside `<dependencyManagement>` tells Maven to import dependency-management entries. It does not put the BOM on the application’s classpath, the set of locations Java uses to find classes. The PostgreSQL declaration uses `runtime` because the application compiles against JDBC interfaces, not PostgreSQL driver classes; Maven still makes the driver available at runtime and to tests.

Maven matches management entries by `groupId`, `artifactId`, `type`, and `classifier`. The defaults for an ordinary dependency are type `jar` and no classifier. A classifier distinguishes a variant of the same artifact. A rule for the ordinary JAR therefore does not automatically manage a declaration for a variant with a different classifier.

Management is useful for a family of libraries that you upgrade together, or when several modules need the same version decision. It is not necessary to publish a BOM for every small project. If one application already gets its versions from Spring Boot, an extra organization BOM that simply repeats those entries adds an upgrade step without making a new decision.

**Key points**
- `<dependencies>` requests libraries; `<dependencyManagement>` supplies rules.
- A BOM import adds no application libraries by itself.
- Maven matches management by group, artifact, type, and classifier.

## Build a Shared BOM

Suppose `orders-api` already inherits a company parent POM that owns compiler and build conventions. Maven allows one parent per project, so the team imports an `orders-platform` BOM instead of switching parents. The BOM imports Spring Boot and Spring AI version rules and publishes those choices together.

```mermaid
flowchart LR
    Boot["Spring Boot BOM"] --> Platform["orders-platform"]
    AI["Spring AI BOM"] --> Platform
    Platform --> Orders["orders-api"]
    Platform --> Billing["billing-api"]
```

1. `Spring Boot BOM` supplies baseline management for Spring Boot and libraries it supports to `orders-platform`.
2. `Spring AI BOM` supplies Spring AI management to `orders-platform`; the platform records the selected release of each BOM.
3. `orders-api` imports `orders-platform` and requests its database dependencies.
4. `billing-api` imports the same `orders-platform` but can request different libraries; it does not inherit the dependencies of `orders-api`.

Here is the complete BOM POM. Its `pom` packaging means the published artifact is project metadata rather than a JAR.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>

    <groupId>com.example.orders</groupId>
    <artifactId>orders-platform</artifactId>
    <version>1.0.0</version>
    <packaging>pom</packaging>

    <properties>
        <spring-boot.version>4.2.0</spring-boot.version>
        <spring-ai.version>2.1.0</spring-ai.version>
    </properties>

    <dependencyManagement>
        <dependencies>
            <dependency>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-dependencies</artifactId>
                <version>${spring-boot.version}</version>
                <type>pom</type>
                <scope>import</scope>
            </dependency>
            <dependency>
                <groupId>org.springframework.ai</groupId>
                <artifactId>spring-ai-bom</artifactId>
                <version>${spring-ai.version}</version>
                <type>pom</type>
                <scope>import</scope>
            </dependency>
        </dependencies>
    </dependencyManagement>
</project>
```

Here is a consumer’s dependency configuration. This fragment replaces the standalone Spring Boot BOM import shown earlier. The service declares its own JPA starter and driver; it does not get an AI client simply because the platform can manage one.

```xml
<dependencyManagement>
    <dependencies>
        <dependency>
            <groupId>com.example.orders</groupId>
            <artifactId>orders-platform</artifactId>
            <version>1.0.0</version>
            <type>pom</type>
            <scope>import</scope>
        </dependency>
    </dependencies>
</dependencyManagement>

<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-data-jpa</artifactId>
    </dependency>
    <dependency>
        <groupId>org.postgresql</groupId>
        <artifactId>postgresql</artifactId>
        <scope>runtime</scope>
    </dependency>
</dependencies>
```

A service that uses an OpenAI model can add the matching starter in its own `<dependencies>` section. Its version comes through `orders-platform` from `spring-ai-bom`.

```xml
<dependency>
    <groupId>org.springframework.ai</groupId>
    <artifactId>spring-ai-starter-model-openai</artifactId>
</dependency>
```

For separate local projects, install the BOM before running commands against the consumer. `install` places the POM in Maven’s local repository, the cache and artifact store on your machine. A clean CI runner cannot see that installation. If CI builds only the consumer, make the published BOM available in a repository CI can resolve. If CI also builds the BOM, it can install the BOM into its own local repository before building the consumer.

```bash
mvn -f orders-platform/pom.xml install
mvn -f orders-api/pom.xml dependency:tree
```

Import two BOMs because you need both sets of rules, not because import order proves they work together. If the imports manage the same coordinate and no higher-priority entry supplies it, the first import wins. Putting Spring Boot first preserves its rule for any overlap in this example; whether that rule works with the Spring AI version you selected is a compatibility question for your tests.

**Key points**
- Import a BOM to share version rules without changing parents.
- Keep actual library requests in each consumer.
- For overlapping imports, order matters where no higher-priority rule exists.
- Publish a shared BOM where clean builds can resolve it.

## Under the Hood

Maven does this work in the build process, not when Spring Boot starts. There are two different objects to inspect. The effective POM is the project model after Maven has assembled inheritance, properties, applicable profiles, and imported management. The resolved dependency graph records what Maven found when it followed dependency requests and selected versions. A version can appear in the effective POM without appearing in the graph.

```mermaid
sequenceDiagram
    participant CLI as Maven
    participant MB as Model Builder
    participant Repo as Repository
    participant Res as Resolver
    CLI->>MB: Build effective POM
    MB->>Repo: Request imported BOM POMs
    Repo-->>MB: Return BOM POMs
    MB-->>CLI: Return result containing effective model
    CLI->>Res: Collect dependencies
    Res->>Repo: Read dependency POMs
    Repo-->>Res: Return dependency POMs
    Res-->>CLI: Return resolved graph
```

1. `Maven` asks `Model Builder` to assemble the effective POM for `orders-api` from its raw POM and inherited configuration.
2. `Model Builder` requests the imported POM for `orders-platform` and follows its nested BOM imports through `Repository`, meaning local or configured remote artifact storage.
3. `Repository` returns the POM metadata. `Model Builder` processes those POMs and obtains their effective management entries. The request is for POMs, not the library JARs listed inside them.
4. `Model Builder` returns a `ModelBuildingResult` containing the effective model. Management injection has already filled in the missing version on the direct JPA starter declaration.
5. `Maven` asks `Resolver` to collect dependencies when a task needs the graph, supplying the project’s direct dependencies and its managed dependencies.
6. `Resolver` reads dependency POMs via `Repository` to discover what those artifacts depend on; this request repeats along the graph.
7. `Repository` returns the POMs that describe those transitive requests. `Resolver` applies management as it follows the requests and resolves conflicts among candidates.
8. `Resolver` returns the resolved graph to `Maven`. Tasks that need actual library files can then obtain the selected artifacts from the repository.

### Build the Model Before Walking the Graph

In Maven 3.9, `org.apache.maven.model.building.ModelBuilder` is the model-building interface; `DefaultModelBuilder` is its standard implementation. It reads the consumer model, processes inheritance and interpolation, which means replacing expressions such as `${spring-boot.version}`, and handles dependency-management imports. The Spring Boot version expression in `orders-platform` is evaluated as part of building that BOM’s model.

`DefaultDependencyManagementImporter` merges the effective management entries from imported BOMs. Think of the result as a map: the key is the dependency’s group, artifact, type, and classifier, and the value holds the managed fields. Entries already in the consumer’s assembled management take precedence over imported entries. Among imports supplying the same otherwise missing key, the first supplies the value. You do not get one BOM’s version and another BOM’s scope merely by importing both for the same key.

`DefaultDependencyManagementInjector` applies management to the project’s declared dependencies. For example, the starter declaration in `orders-api` has no `<version>`, so it receives the managed value `4.2.0`. If that direct declaration had an explicit version, the explicit version would remain. Management still stays in the model because Maven also needs it later to govern transitive requests.

### Apply Management Before Settling Conflicts

`org.apache.maven.project.ProjectDependenciesResolver` is Maven’s interface for resolving a project’s dependencies. Its `DefaultProjectDependenciesResolver` implementation bridges the Maven project model and Maven Resolver. It supplies direct and managed dependencies for collection; Maven Resolver exposes collection and resolution operations through `org.eclipse.aether.RepositorySystem`.

During collection Maven needs dependency descriptors: metadata describing a dependency and its own requests. As the collector follows an edge to a transitive dependency, dependency management can replace the requested version. For example, a dependency’s POM may ask for one PostgreSQL driver version while the consuming project manages a different one. The version in the dependency’s POM does not change on disk; it is the request in this consumer’s graph that is governed by management.

Conflict resolution is the process of choosing among competing requests for the same artifact. In Maven 3.9, the ordinary rule is the nearest definition: the shortest dependency path from the project wins, with the first declaration winning at the same depth. It is not a newest-version rule. Management and nearest-definition selection answer different questions. First ask what versions the graph requests after management. Then ask which competing request wins. An explicit direct version can survive model construction and win because it is at depth one.

All of this runs in the Maven JVM. Maven can perform repository work concurrently, and a parallel multi-module build can work on several projects at once, but whichever repository response arrives first does not decide the winner. Import priority comes from the model and conflict priority comes from the graph. By the time a test JVM or the application loads classes, Maven has already made the version decision for the classpath it supplied.

### See It Yourself

Use the Maven Help Plugin to inspect the model and the Maven Dependency Plugin to inspect the graph. Run these against the same checkout, with the same active profiles and settings that the failing build used.

```bash
mvn help:effective-pom -Dverbose -Doutput=target/effective-pom.xml
mvn dependency:tree -Dverbose \
  -Dincludes=org.springframework.boot:spring-boot-starter-data-jpa,org.postgresql:postgresql
```

Open `target/effective-pom.xml` and look for `postgresql` first under `<dependencyManagement>` and then under `<dependencies>`. The first is the rule; the second is the direct request after model construction. Verbose effective-POM output adds origin comments, which help distinguish a rule inherited from a parent from one defined in a BOM. The tree shows the chosen driver version and scope; verbose output can also show omitted competing nodes when present. If the driver appears only in management and nowhere in the resolved tree, Maven knows a version but has no dependency path to it.

**Key points**
- Maven builds the effective model before collecting dependencies.
- An explicit direct version is not replaced by a managed version.
- Management can change transitive requests before conflict resolution.
- Inspect the effective POM for rules and the tree for selections.

## Handle Overrides and Production Failures

A BOM upgrade can succeed at compilation and still fail at runtime. Imagine a starter was compiled against a library version with a particular method, but the application ships an older version without it. The JVM can raise `NoSuchMethodError` when a request first takes that path. Build success and even application startup tell you little about a method that runs only when the service reconnects to a database or handles a rarely used input.

```mermaid
flowchart TD
    Failure["Runtime linkage failure"] --> Tree["Inspect runtime tree"]
    Tree --> Check["Is an explicit version selected?"]
    Check -->|Yes| Pin["Remove or justify the pin"]
    Check -->|No| Rule["Trace the governing rule"]
    Pin --> Test["Test the packaged service"]
    Rule --> Test
```

1. `Runtime linkage failure` is the symptom: a class or member required by compiled code cannot be linked when that code runs.
2. `Inspect runtime tree` identifies the artifact and version Maven selected for runtime; compare that result with the artifact actually deployed.
3. `Is an explicit version selected?` asks whether a direct declaration overrides the platform’s intended version.
4. `Yes` leads to `Remove or justify the pin`: remove a redundant explicit version, or document and verify an intentional exception.
5. `No` leads to `Trace the governing rule`: check the effective management, including local entries, inherited entries, and import order. If there is no matching rule, inspect the competing dependency paths.
6. Both paths lead to `Test the packaged service`: run what you will ship and execute the failing behavior, since a green dependency report does not prove binary compatibility.

### Remove Accidental Pins

A pin is a version you set explicitly to keep Maven from taking the version it would otherwise select. This declaration is wrong when the service is meant to follow its imported platform. The old version is illustrative; it does not assert a particular defect in that driver.

```xml
<dependency>
    <groupId>org.postgresql</groupId>
    <artifactId>postgresql</artifactId>
    <version>42.7.3</version> <!-- Overrides platform management for this request. -->
    <scope>runtime</scope>
</dependency>
```

Keep the direct declaration if the application needs the driver, but remove the version so its ownership moves back to the platform:

```xml
<dependency>
    <groupId>org.postgresql</groupId>
    <artifactId>postgresql</artifactId>
    <!-- No version: use the imported management rule. -->
    <scope>runtime</scope>
</dependency>
```

### Put Deliberate Overrides Where They Apply

A security fix sometimes cannot wait for the next tested Spring Boot release. If the team approves a temporary version exception, add an explicit management entry to `orders-platform` and publish a new platform version. The following fragment belongs alongside the BOM imports inside the platform’s `<dependencyManagement><dependencies>`. The property is a placeholder for the exact reviewed release, not a recommendation for any specific driver version.

```xml
<dependency>
    <groupId>org.postgresql</groupId>
    <artifactId>postgresql</artifactId>
    <!-- Set this property in orders-platform to the approved exact version. -->
    <version>${approved-postgresql.version}</version>
</dependency>
```

An explicit local management entry wins over an imported rule for the same key without relying on the order of those entries. By contrast, a property you define in a consumer does not rewrite a version that an imported BOM has already interpolated in its own model. Property overrides you may have used with Spring Boot parent inheritance do not work the same way when you import the Boot BOM.

Set a removal condition for an exception: for example, remove the driver override when the platform moves to a tested Boot release that manages the required fix. Overrides cost review time because you now own the compatibility check. Resist the urge to pin individual pieces of a tightly coupled family, such as Jackson, without checking what its other modules expect.

For a production incident, inspect the build and the shipped artifact separately. `dependency:tree` answers what Maven selected for the project you ran it against. It does not tell you whether deployment picked up that build, whether packaging copied an extra JAR, or which JAR supplied the class involved in the linkage failure. A packaged-service test that exercises reconnection and retry paths can catch a missing method that a startup check misses. If a code path is reached mainly after a connection pool is exhausted, the first evidence may be a burst of failures under load rather than a failed deployment.

```bash
mvn dependency:tree -Dscope=runtime -Dverbose \
  -Dincludes=org.postgresql:postgresql
```

**Key points**
- Remove accidental direct pins instead of chasing their versions across services.
- Own temporary overrides in one place and give them a removal condition.
- A consumer property does not re-interpolate an imported BOM.
- Check the shipped artifact and exercise the code path that failed.

## What Dependency Management Is NOT

```mermaid
flowchart TD
    Question["What are you trying to control?"]
    Question -->|Library version| BOM["Dependency management"]
    Question -->|Library presence| Deps["Dependencies"]
    Question -->|Maven plugin version| Plugins["Plugin management"]
    Question -->|Runtime compatibility| Tests["Integration tests"]
```

1. `What are you trying to control?` separates four decisions that often get mixed together in build reviews.
2. `Library version` leads to `Dependency management`: put the rule for a matching artifact there.
3. `Library presence` leads to `Dependencies`: declare the library you need or confirm that an intended transitive path brings it in.
4. `Maven plugin version` leads to `Plugin management`: set defaults for a build plugin rather than managing it as an application dependency.
5. `Runtime compatibility` leads to `Integration tests`: run the actual combination against the systems and code paths that matter.

### Not a Dependency Declaration

Managing `postgresql` does not add the driver, and importing `spring-ai-bom` does not add an OpenAI client. If a dependency disappears from the tree after an upgrade, a management rule with its name does not keep it alive. Declare a direct dependency if your application needs it as part of its own runtime or compilation contract.

An exclusion is different again: it removes a transitive request from a particular dependency path. Managing a version does not exclude the dependency, and excluding it on one path does not stop another path from bringing it in. Use management when the right library is present at the wrong version; inspect declarations and paths when the library should not be present at all.

### Not a Parent or Plugin Policy

A parent POM can supply inheritable build configuration, plugin management, properties, and dependency management. A BOM import takes dependency management, not the imported POM’s build configuration. Importing `spring-boot-dependencies` therefore does not recreate all the behavior of inheriting `spring-boot-starter-parent`.

A plugin is code Maven runs to build or inspect the project. It has its own version and dependencies. Application dependency management does not govern a plugin’s dependency graph. This example sets a default version for the Spring Boot Maven plugin without declaring an execution:

```xml
<build>
    <pluginManagement>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
                <version>4.2.0</version>
            </plugin>
        </plugins>
    </pluginManagement>
</build>
```

`<pluginManagement>` does not schedule the Spring Boot plugin’s `repackage` goal. If you want that goal to run as part of the build, configure the plugin and execution in the build or inherit the configuration from a parent. Keep that decision separate from which Spring Boot libraries the application resolves.

### Not a Compatibility Test or Lockfile

A lockfile records concrete resolutions to reproduce a dependency graph. A BOM supplies rules for matching coordinates; it does not enumerate the exact effective graph of every consumer. The service’s declarations, scopes, unmanaged requests, and build configuration still matter. Two services importing the same BOM can resolve different sets of artifacts, and an explicit direct version can make even a shared artifact differ.

A BOM also cannot test a combination created by your local overrides or by importing multiple platforms. Review the selected graph when those inputs change, then run integration tests against the database or external service the application uses. The BOM reduces the number of version decisions in each service. It does not transfer responsibility for the resulting application to the BOM publisher.

**Key points**
- A managed version neither adds nor excludes a library. A management entry can separately supply exclusions for a matching dependency path.
- Imports do not carry parent build conventions or plugin management.
- A shared BOM is neither a lockfile nor evidence of runtime compatibility.

## Putting It All Together

Treat a platform upgrade as a versioned change with two owners. The platform owner selects and tests the baseline BOM releases and any exceptions. The application owner reviews what changed in that application’s graph and validates the behavior it depends on. This keeps service upgrades independent without giving every service a separate list of library versions to maintain.

```mermaid
flowchart LR
    Publish["Publish platform release"] --> Update["Update consumer import"]
    Update --> Review["Review model and graph"]
    Review --> Verify["Verify service behavior"]
    Verify --> Roll["Roll out consumer"]
```

1. `Publish platform release` makes a reviewed BOM, for example `orders-platform:1.1.0`, available to clean builds without modifying the published `1.0.0`.
2. `Update consumer import` changes the platform version in `orders-api` and leaves the service’s list of actual dependencies intact unless the service needs a different library.
3. `Review model and graph` checks that the intended version rules took effect and that the consumer selected the expected libraries and scopes.
4. `Verify service behavior` runs the build’s verification checks and exercises the packaged application against the database, including any path affected by the upgrade.
5. `Roll out consumer` deploys the verified artifact. If the rollout fails, redeploy the prior known-good artifact and use the previous platform release as the baseline for the next build.

In the service pull request, update the version on the import, not the versions already managed by that import:

```xml
<dependency>
    <groupId>com.example.orders</groupId>
    <artifactId>orders-platform</artifactId>
    <version>1.1.0</version>
    <type>pom</type>
    <scope>import</scope>
</dependency>
```

For a before-and-after comparison, run the following from `orders-api` on the baseline and again on the candidate revision. Give the reports distinct names so you can compare them after the second run. Use equivalent repositories, profiles, and settings for both runs.

```bash
mkdir -p target
REV=baseline   # set REV=candidate for the second run
mvn dependency:tree -Dscope=runtime -DoutputFile="target/runtime-tree-$REV.txt"
mvn verify
```

Look first at the changes you expected. A driver upgrade should change the selected driver version. If it does not, check for a direct pin or a higher-priority rule before changing another POM. Look next at changes you did not expect: a new runtime artifact, a missing driver, or versions from different release lines in a closely related library family. Finally, check what `verify` actually runs in this build. The Maven phase runs the checks configured for it; it does not create an integration test or automatically launch the packaged service.

That is the difference from the team’s first fix. `orders-api` still declares its own JPA starter and driver. The platform owns the version choice, Maven reports what it selected, and the service tests whether it can ship the result. `billing-api` can adopt the same baseline on its own schedule without copying a single driver pin.

**Key points**
- Publish a new platform release rather than changing an existing one.
- Review the consumer’s resolved graph alongside the BOM version change.
- Verify the behavior you ship and retain a known-good deployment artifact.
