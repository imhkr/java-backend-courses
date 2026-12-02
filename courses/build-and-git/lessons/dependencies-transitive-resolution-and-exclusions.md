# Dependencies, Transitive Resolution, and Exclusions

Your receipt service needs to turn `Tea & biscuits` into `Tea &amp; biscuits` before it puts the label on a web page. You add Apache Commons Text to `pom.xml`, the file that describes your Maven project. The Java code is one method call.

Then you run `mvn dependency:tree`. The report shows Commons Lang under Commons Text. You never asked for Commons Lang. Is it safe to remove it? And if another library asks for a different version, which one will your service actually run?

You try removing Commons Lang from the path through Commons Text. Your compiler can still find the escaping method: it lives in the Commons Text JAR, the archive that holds the library's compiled classes. But finding that method at compile time is not the same as having every class its implementation needs when the service runs.

You undo the removal and follow the paths in the report. Now you can answer three separate questions: why a library is present, which version Maven chose, and whether the library belongs on the list of files Java searches at compile time, at runtime, or in tests.

**Maven dependency resolution follows the libraries your project declares and the libraries they require, selects versions where those paths disagree, and determines which dependencies are available for each build or runtime use.**

## Read a Dependency as a Relationship

A *dependency* is a requirement your project declares on an *artifact*, a published file such as a JAR. You identify a typical JAR with three *coordinates*: `groupId` identifies its publishing group, `artifactId` names the artifact within that group, and `version` identifies a release. Maven commands often write the three together as `groupId:artifactId:version`.

A *direct dependency* is one your project declares under `<dependencies>`. A *transitive dependency* is one your project reaches through another dependency. In this example, the receipt app declares Commons Text, and the POM published with Commons Text declares Commons Lang. Maven reads both declarations; it does not scan your source files to decide what to fetch.

```mermaid
flowchart LR
    receipt["Receipt app"] --> text["Commons Text 1.14.0"]
    text --> lang["Commons Lang 3.18.0"]
```
1. **Receipt app** declares **Commons Text 1.14.0** directly because the app calls its HTML-escaping method.
2. **Commons Text 1.14.0** declares **Commons Lang 3.18.0** in its own POM. Maven reads that POM to discover the second link.
3. Maven reaches **Commons Lang 3.18.0** two links from **Receipt app**, so it is a transitive dependency of the app even though the app does not declare it.

A *dependency graph* is a map of those artifacts and the links between them. It becomes more useful than a flat list as soon as two libraries request the same artifact. The flat list can tell you that Commons Lang is present. The graph can tell you which declaration brought it in and whether removing that link would make a difference.

Create this `pom.xml` at the root of a small Java 25 project. The application has one direct dependency. The entries under `<build>` are *plugins*: tools Maven runs to do build work. Here, one compiles the source and the other provides dependency-reporting commands. Pinning those plugin versions makes the exercise use the same tools on different machines.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>receipt-preview</artifactId>
    <version>1.0.0</version>

    <properties>
        <maven.compiler.release>25</maven.compiler.release>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.apache.commons</groupId>
            <artifactId>commons-text</artifactId>
            <version>1.14.0</version>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.14.0</version>
            </plugin>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-dependency-plugin</artifactId>
                <version>3.8.1</version>
            </plugin>
        </plugins>
    </build>
</project>
```

The version numbers here make the example predictable; they are not recommendations to upgrade or downgrade an existing service. In an existing service, first establish which version is selected and why. A version change without that baseline makes it harder to tell whether you fixed the intended path or accidentally changed a different one.

**Key points**
- Your declarations supply the first links in the graph; library POMs supply subsequent links.
- Direct and transitive describe how you reach an artifact, not whether it is important.
- A graph explains why a JAR is present; a flat list does not.

## Choose the Scope That Matches the Job

A *classpath* is the list of directories and JARs Java searches for classes. Maven builds different classpaths for compiling the main source, running the application, and compiling and running tests. A dependency's *scope* tells Maven which of those uses the dependency belongs to and affects how it is carried through dependency links.

```mermaid
flowchart LR
    text["Commons Text with compile scope"] --> compile["Main compilation"]
    text --> runtime["Application runtime"]
    text --> tests["Test compilation and execution"]
```
1. **Commons Text with compile scope** is available during **Main compilation**, so the Java compiler can check the call to its escaping method.
2. The same dependency belongs on the **Application runtime** classpath because the application must execute that method.
3. It also belongs on the classpath for **Test compilation and execution**, where tests need to exercise the application's real code.

These are the standard Maven classpaths for a directly declared dependency. In the test column, “yes” means available both to compile tests and to execute them. “Main runtime” describes the application classpath Maven calculates, not a promise that your deployment copies every file into place.

| Scope | Main compile | Main runtime | Tests | Use it when |
|---|---|---|---|---|
| `compile` | Yes | Yes | Yes | Main code uses the library's classes or methods and needs them at runtime. This is the default. |
| `provided` | Yes | No | Yes | You compile against an API, but the deployment environment supplies it at runtime. |
| `runtime` | No | Yes | Yes | Main code compiles against another API, and the implementation is needed only when it runs. |
| `test` | No | No | Yes | Only test code needs the library. |
| `system` | Yes | No | Yes | You supply a file through `systemPath` rather than resolving it from a repository. Avoid this in shared builds. |
| `import` | — | — | — | Inside `<dependencyManagement>`, import the managed entries from another POM. This does not add a JAR. |

For example, a servlet application deployed to an existing compatible container can compile against the Servlet API with `provided`. An application that uses only the JDK's `java.sql` interfaces can use `runtime` for the PostgreSQL JDBC driver. If main code imports a PostgreSQL-specific class, the driver is now a compile-time dependency too. JUnit belongs in `test` when only test sources call it. These declarations illustrate those three cases; the receipt preview does not need any of them.

```xml
<dependencies>
    <dependency>
        <groupId>jakarta.servlet</groupId>
        <artifactId>jakarta.servlet-api</artifactId>
        <version>6.1.0</version>
        <scope>provided</scope> <!-- The deployment container supplies the API. -->
    </dependency>
    <dependency>
        <groupId>org.postgresql</groupId>
        <artifactId>postgresql</artifactId>
        <version>42.7.7</version>
        <scope>runtime</scope> <!-- Main source uses java.sql, not driver types. -->
    </dependency>
    <dependency>
        <groupId>org.junit.jupiter</groupId>
        <artifactId>junit-jupiter</artifactId>
        <version>6.1.0</version>
        <scope>test</scope> <!-- Only test sources use JUnit. -->
    </dependency>
</dependencies>
```

Scopes also combine along a path. If your app declares a library as `compile` and that library declares a helper as `runtime`, the helper can reach your app as `runtime`; it does not become available to compile your main source just because its parent is. Likewise, a library's own `test` and `provided` dependencies do not propagate to you through its dependency declaration. If your code needs an API that library marks `provided`, decide how your own app gets it.

For the receipt app, leave the scope unspecified. Put this class in `src/main/java/com/example/receipts/ReceiptPreview.java`.

```java
package com.example.receipts;

import org.apache.commons.text.StringEscapeUtils;

public final class ReceiptPreview {
    private ReceiptPreview() {
    }

    public static void main(String[] arguments) {
        String label = "Tea & biscuits";
        System.out.println(StringEscapeUtils.escapeHtml4(label));
    }
}
```

The first launch below is deliberately wrong: `target/classes` holds the app's compiled classes, not the Commons Text or Commons Lang JAR. The second launch asks Maven to write the computed runtime dependency classpath to a file, then passes that list and the app's classes to Java. The launch commands use the colon separator for macOS and Linux.

```bash
mvn compile
java -cp target/classes com.example.receipts.ReceiptPreview  # Wrong: no library JARs.

mvn dependency:build-classpath -DincludeScope=runtime \
    -Dmdep.outputFile=target/runtime-classpath.txt
java -cp "target/classes:$(cat target/runtime-classpath.txt)" \
    com.example.receipts.ReceiptPreview  # Right: app classes plus runtime JARs.
```

The second launch prints `Tea &amp; biscuits`. Maven made the libraries available to the compiler during `mvn compile`; it did not change what a later `java` command searches.

**Key points**
- Choose scope based on where code needs the dependency, not on whether you want a shorter report.
- A dependency can be present in tests and absent from the main runtime classpath.
- `import` supplies managed information about dependencies; it is not a way to add a library.

## Under the Hood

When you run `mvn compile`, Maven first needs a complete project description. Then it needs the files to hand to the compiler. Those are different jobs: a complete description can tell Maven that it needs Commons Text without yet telling it which file paths to pass to `javac`.

```mermaid
sequenceDiagram
    participant Build as Maven
    participant Model as Model builder
    participant Resolve as Resolver
    participant Repo as Repositories
    participant Javac as javac
    Build->>Model: Build effective POM
    Model-->>Build: Return project model
    Build->>Resolve: Request compile dependencies
    loop As eligible dependency paths are discovered
        Resolve->>Resolve: Apply collection filters to candidate edges
        Resolve->>Repo: Read an eligible dependency's POM
        Repo-->>Resolve: Return the POM
        Resolve->>Resolve: Discover child dependency declarations
    end
    Resolve->>Resolve: Mediate conflicts in the collected graph
    Resolve->>Repo: Locate selected JARs
    Repo-->>Resolve: Return JAR files
    Resolve-->>Build: Return resolved artifacts
    Build->>Javac: Compile with classpath
```
1. **Maven** asks the **Model builder** for the *effective POM*: the project configuration after Maven has applied defaults, inheritance, active configuration, and other model rules. The **Model builder** returns the resulting project model.
2. **Maven** requests dependency resolution for compilation. **Resolver** starts from the project's declarations and checks candidate edges as it traverses the graph. For eligible edges, it reads dependency POMs from **Repositories** to discover child declarations without inspecting bytecode.
3. **Resolver** repeats these checks as it discovers new edges, then mediates competing versions in the collected graph.
4. **Resolver** asks **Repositories** to locate the selected JARs. **Repositories** supply the files, and **Resolver** returns the resolved artifacts and their file locations to **Maven**.
5. **Maven** supplies the classpath through the Compiler Plugin to **javac**. The compiler uses the JAR files to check your source; it does not read Maven coordinates or decide between versions.

### From declarations to files

In Maven 3.9, `DefaultProjectBuilder` works with the model builder and exposes the build project as a `MavenProject`. At this point, Maven knows the app's direct declarations and effective build configuration. That model does not yet contain an expanded map of every library reachable from Commons Text.

For dependency work, `DefaultProjectDependenciesResolver` uses the Maven Resolver `RepositorySystem` interface. It supplies a `CollectRequest` with the project's dependencies, managed dependencies, and repositories. A *repository* is a place Maven can find artifacts by coordinate. The local repository stores downloaded artifacts and artifacts installed locally; a configured remote repository can supply missing files. Both POMs and JARs can be reused from the local repository.

During collection, Resolver represents what it finds with `DependencyNode` objects and child links. A dependency occurrence carries details such as its scope, whether it is optional, and its exclusions. An *optional dependency* is one the declaring library can use but does not automatically pass on to its consumers. Resolver can follow a dependency for the library that declares it without automatically adding it for your application. An *exclusion* is a filter you attach to a dependency path. Resolver's `ExclusionDependencySelector` carries the applicable filters as collection descends. That is why an exclusion on one path does not affect a sibling path.

A library version in the graph does not necessarily mean its JAR has been downloaded for your compile. Maven can learn that a candidate exists by reading POMs. Collecting the graph and resolving files for a particular use are separate operations; one answers what the relationships are, and the other finds the needed files.

### When two paths disagree

For ordinary JARs, candidates with the same group ID, artifact ID, file extension, and classifier compete. A *classifier* identifies a variant of the artifact, such as `tests`; the ordinary JAR in this example has none. Two versions of that ordinary JAR compete even when the requests come from dependencies with different scopes.

*Version mediation* is the decision about which competing version to use. The Maven 3.9 Resolver has a `ConflictResolver` graph transformer; its `NearestVersionSelector` implements the usual nearest-wins rule. In a graph with fixed versions and no overriding management, count the links from the project. Commons Text requests Commons Lang `3.18.0` at distance two. If the app directly requests Commons Lang `3.19.0`, the direct request is at distance one and wins. A direct request for `3.17.0` would also win against that same transitive request. “Nearest” is about the path, not the numerical version.

At equal depth, the first declaration wins in the ordinary case of two paths through different direct dependencies. Suppose the app lists an internal `receipt-renderer` first and an `invoice-exporter` second. The renderer requests Commons Lang `3.18.0`, and the exporter requests `3.19.0`, each one link below its own declaration. The renderer's path wins the tie. Reordering those direct dependencies can change the result, but it is a poor way to communicate a version decision. Use a direct declaration when the app uses the library directly, or manage the version explicitly when the goal is to control a transitive dependency. Management sets defaults or overrides for matching dependencies; it does not, by itself, add a dependency path.

Maven makes these decisions during the build. In the simple single-module build shown here, Maven runs the goals in order, and the Compiler Plugin uses `javac` in the build JVM by default. Resolver can transfer files concurrently, but a faster download does not win a version tie. Later, a separate JVM runs `ReceiptPreview` and looks for classes on the supplied classpath. It does not consult the POM or rerun mediation.

### See It Yourself

Run the first command with the initial POM. Find Commons Text under the project and Commons Lang under Commons Text. Then run the filtered command. `-Dincludes` focuses the report on matching dependencies and the paths to them; `-Dverbose` can show entries omitted because they lost a conflict or duplicated a selected dependency. After adding the direct Commons Lang declaration in the next section, repeat both tree commands and look for the change in depth and selected version.

```bash
mvn dependency:tree
mvn dependency:tree -Dverbose -Dincludes=org.apache.commons:commons-lang3
mvn -X clean compile
```

The last command enables Maven debug logging and forces a fresh compile. Look for the compiler's classpath and compare its Commons Lang JAR path with the selected artifact in the tree. The tree explains the selection; the compiler inputs show the files used for this compile. A path removed by an exclusion is filtered during collection, so do not expect `-Dverbose` to recover it as an omitted conflict.

**Key points**
- Maven reads POMs to collect dependency paths and resolves JAR files for the classpath it needs.
- For competing fixed versions, a shorter path wins; ordinary ties between paths follow declaration order.
- Use the tree to explain selection and the actual classpath to check which files a tool receives.

## Exclude One Path, Not a Library

An `<exclusion>` says not to follow a matching `groupId` and `artifactId` through the dependency on which you place it. It is not a version filter: it applies to any version of that match on the path. Subdependencies reachable only through the removed node also disappear from that path. If another eligible path still reaches them, they can remain in the project.

```mermaid
flowchart LR
    receipt["Receipt app"] --> text["Commons Text"]
    text --> cutoff["Commons Lang path excluded here"]
    receipt --> lang["Commons Lang declared directly"]
```
1. **Receipt app** still declares **Commons Text**. The exclusion does not remove Commons Text itself.
2. **Commons Text** leads to **Commons Lang path excluded here**. Resolver does not follow that route to Commons Lang, even though the published Commons Text POM still declares it.
3. **Receipt app** also reaches **Commons Lang declared directly** through an independent link. The exclusion on the Commons Text declaration has no effect on that link.

As an experiment, replace the original Commons Text entry with this one. With no other route to Commons Lang in the example, it disappears from the tree. That makes the tree shorter, but it does not remove Commons Text's requirement for its helper library.

```xml
<dependency>
    <groupId>org.apache.commons</groupId>
    <artifactId>commons-text</artifactId>
    <version>1.14.0</version>
    <exclusions>
        <exclusion>
            <groupId>org.apache.commons</groupId>
            <artifactId>commons-lang3</artifactId> <!-- Wrong: removes a required library. -->
        </exclusion>
    </exclusions>
</dependency>
```

If your goal is to select a version, excluding a required artifact is the wrong operation. Restore the original Commons Text declaration. Suppose the app now also normalizes whitespace and calls Commons Lang itself. Declare Commons Lang directly alongside Commons Text. The direct request selects the version in this example, and leaving the Commons Text path intact preserves the explanation of why that library also needs it.

```xml
<dependencies>
    <dependency>
        <groupId>org.apache.commons</groupId>
        <artifactId>commons-text</artifactId>
        <version>1.14.0</version>
    </dependency>
    <dependency>
        <groupId>org.apache.commons</groupId>
        <artifactId>commons-lang3</artifactId>
        <version>3.19.0</version> <!-- App code uses this library directly. -->
    </dependency>
</dependencies>
```

Put the new entry point in `src/main/java/com/example/receipts/NormalizedReceiptPreview.java`. This class could compile against the original transitive copy. The direct declaration is still the right design: if a future Commons Text release stops depending on Commons Lang, your app's normalization dependency should not disappear with it.

```java
package com.example.receipts;

import org.apache.commons.lang3.StringUtils;
import org.apache.commons.text.StringEscapeUtils;

public final class NormalizedReceiptPreview {
    private NormalizedReceiptPreview() {
    }

    public static void main(String[] arguments) {
        String label = "  Tea  &  biscuits  ";
        String normalizedLabel = StringUtils.normalizeSpace(label);
        System.out.println(StringEscapeUtils.escapeHtml4(normalizedLabel));
    }
}
```

A good exclusion removes something your application genuinely should not get from that route. For example, two integrations might bring different implementations of the same logging API. If the service deliberately uses one implementation, it can exclude the unwanted one from the integration that introduces it. Before making that change, check that the integration uses the common API rather than calling the excluded implementation directly. Then check for other paths to the unwanted artifact. Neither question is answered by writing the exclusion.

The cost of guessing shows up at runtime. If a required class is absent, code can fail with `NoClassDefFoundError` when the JVM first needs that class. If the class exists but the selected version lacks a method that another library was compiled to call, the JVM can throw `NoSuchMethodError`. A service can start and pass a health check, then hit the broken call when the first batch of receipt exports exercises it. Restarting the same deployment leaves the same files in place. Run the affected feature with the deployed classpath before shipping a change like this.

**Key points**
- An exclusion cuts a path; another path can still bring in the same artifact.
- Declare libraries your code calls directly, even if they are already available transitively.
- Removing a required library and selecting a different version are different operations with different failure modes.

## What Maven Dependency Resolution Is NOT

```mermaid
flowchart LR
    pom["Project POM"] --> project["Project dependencies"]
    pom --> plugins["Plugin dependencies"]
    pom --> packaging["Packaging rules"]
    packaging --> files["Deployed files"]
```
1. The **Project POM** declares **Project dependencies**, which Maven resolves for uses such as main compilation, runtime, and tests.
2. The **Project POM** also configures build plugins. **Plugin dependencies** are resolved separately to run those tools; they are not automatically app dependencies.
3. The **Project POM** configures **Packaging rules**, which determine what the build puts into its deliverable. Inspect the **Deployed files** to verify what the process actually receives.

### Not a Search for the Newest Release

With fixed versions, Maven chooses among the requests in the graph after applicable management. It does not search repositories for something newer and substitute that release. That predictability is valuable, but it also means a library compiled against a newer version can receive an older one in your app. A successful build or a tidy tree does not prove that those versions work together.

### Not the Plugin Classpath

Adding an artifact under the project's `<dependencies>` does not change the version of that artifact used internally by a Maven plugin. Plugins run with their own class-loading context: they load their tool classes separately from your app's classes. If a dependency report is clean but a build tool itself fails to start, check which plugin emitted the error before changing application dependencies.

### Not a Check of the Shipped Application

An ordinary Maven JAR contains your compiled classes and resources, not all the transitive JARs beside or inside it. A packaging step may create a different layout, and a deployment environment may provide libraries that Maven omits from the main runtime classpath. Neither fact is established by `mvn dependency:tree`. Also, tests can see `test` and `provided` libraries that the application launch does not see. Validate the artifact or launch command that production actually uses.

**Key points**
- A selected version is not necessarily the newest or compatible with every caller.
- Application dependencies and build-tool dependencies are separate.
- A resolved dependency and a deployed file are not the same thing.

## Putting It All Together

When a dependency surprises you, start by naming the symptom. “There is an extra library” is a path question. “The wrong version won” is a mediation question. “It builds, but the process cannot find a class” is a runtime classpath question. You can use the same tree to start investigating all three, but they call for different changes.

```mermaid
flowchart TD
    inspect["Inspect dependency tree"] --> version["Wrong version selected"]
    inspect --> path["Unwanted path found"]
    inspect --> runtime["Class missing at runtime"]
    version --> select["Declare or manage the version"]
    path --> exclude["Exclude only the unwanted path"]
    runtime --> compare["Compare launch classpath"]
    select --> verify["Rebuild and run affected code"]
    exclude --> verify
    compare --> verify
```
1. At **Inspect dependency tree**, look for the expected coordinate and, if present, check the selected version and parent links. For a missing runtime class, use the tree as a baseline and compare it with the actual launch classpath before deciding whether resolution or deployment is at fault.
2. For **Wrong version selected**, **Declare or manage the version**. Declare it when your code depends on it; manage it when you need to control a version without adding a new dependency path.
3. For **Unwanted path found**, **Exclude only the unwanted path** after checking that the caller can run without that artifact. Search the whole tree for other paths to it.
4. For **Class missing at runtime**, **Compare launch classpath** with the selected dependencies. Check both the files your process can see and whether those files contain the versions you intended.
5. All three routes end at **Rebuild and run affected code**. A passing startup check is not a substitute for calling the feature whose dependencies changed.

For this example, keep the two direct declarations, then rerun the focused report and launch the app with a freshly generated runtime classpath:

```bash
mvn dependency:tree -Dverbose -Dincludes=org.apache.commons:commons-lang3

mvn clean compile dependency:build-classpath \
    -DincludeScope=runtime \
    -Dmdep.outputFile=target/runtime-classpath.txt

java -cp "target/classes:$(cat target/runtime-classpath.txt)" \
    com.example.receipts.NormalizedReceiptPreview
```

Check that `3.19.0` is selected and that the app prints `Tea &amp; biscuits`. These checks answer different questions. The tree shows that your declaration controls the version. The launch shows that the selected libraries are present and that the normalization and escaping calls work together for this input. In your receipt service, extend that second check to the actual packaged artifact and the receipt path you deploy.

**Key points**
- Diagnose the graph before editing the POM: is the problem a version, a path, or a missing runtime file?
- Make the smallest change that expresses the intent: set a scope, select a version, or cut a specific path.
- Recheck both the selected artifact and the code that runs with it.
