# Starters and Dependency Management

Your team adds `GET /orders/42` to a Java service. The endpoint should return a status and a small JSON response. The controller takes a few lines. The build takes longer: you need Spring MVC to route the request, a servlet server to accept it, and Jackson to write the response. Someone has to pick versions of those libraries that work together.

A teammate adds each library by hand. The endpoint works locally, but after another team adds a dependency, the packaged service fails with `NoSuchMethodError`. That error means code tried to call a method that is not present in the class the JVM loaded. The compiler and the running application did not necessarily see the same library, and the controller gives you no clue which version ended up in production.

You replace the hand-picked web libraries with `spring-boot-starter-webmvc` and use Spring Boot `4.2.0` as the source of version defaults. The starter pulls in the web stack. Boot’s version defaults give the build a consistent starting point for choosing versions. Those are two separate jobs.

The next time a dependency changes, you have three concrete things to inspect: what your build asks for, what the build tool selects for runtime, and what the packaged application actually contains. You no longer have to guess from the controller or from a version written in someone else’s build file.

**A Spring Boot starter is a dependency that brings in a set of libraries for a feature, while dependency management supplies version rules for libraries the build already needs.**

## Two Decisions in Every Build

A **dependency** is an artifact your project uses. An artifact is a published file, such as a JAR of compiled Java classes or a POM that describes a Maven project. Maven identifies a dependency by its group ID, artifact ID, and version. For example, the group ID is `org.springframework.boot`, the artifact ID is `spring-boot-starter-webmvc`, and this lesson uses version `4.2.0`.

A **direct dependency** is one you declare in your own build. A **transitive dependency** is one reached through another dependency. You declare the Web MVC starter directly. Spring MVC and the default embedded server arrive through dependency paths from the starter. “Embedded” means the server runs inside the Java application process; you do not deploy your controller to a separately installed Tomcat.

A **bill of materials**, or BOM, publishes version rules for a collection of artifacts. Boot’s BOM is `org.springframework.boot:spring-boot-dependencies`. In Maven, a BOM import contributes entries to `dependencyManagement`. If you import the BOM but add no web dependency, you have gained version rules, not a web server.

```mermaid
flowchart LR
    Decl["Declared starter"] --> Need["Required artifacts"]
    Bom["Boot BOM"] --> Rules["Version rules"]
    Need --> Select["Build tool"]
    Rules --> Select
    Select --> Runtime["Runtime classpath"]
```

1. **Declared starter** is the Web MVC dependency you write in your build. Its metadata gives the build tool paths to the **Required artifacts**.
2. **Boot BOM** provides **Version rules** for artifacts it manages. Those rules do not create a dependency path.
3. **Required artifacts** reach the **Build tool** through direct and transitive declarations. That tells the tool what it needs to find.
4. **Version rules** reach the same **Build tool** through dependency management. The tool applies those rules and its own conflict-resolution behavior to decide which versions to use.
5. The **Build tool** produces the **Runtime classpath**, the set of locations from which the application can load classes and resources when it runs.

The split matters when you choose a starter. Use `spring-boot-starter-webmvc` when your process serves Spring MVC endpoints. Use `spring-boot-starter-restclient` when your process needs the synchronous `RestClient` to call another service but does not serve HTTP itself. A command-line importer that calls a supplier API has no reason to start an inbound servlet server.

It also matters when you upgrade. Boot manages versions for many libraries, but it cannot certify every library you bring into the same process. A BOM gives you a curated starting point; adding a third-party library can still introduce a dependency request whose compatibility you need to check. Declaring fewer versions yourself makes it easier to tell which changes are yours and which arrived with a Boot upgrade.

In Maven, a **parent POM** is build configuration inherited by a project. The Boot starter parent gives you Boot’s dependency management and Maven build defaults, including plugin management. A **plugin** runs work as part of the build, such as compiling or packaging. Importing Boot’s BOM without inheriting its parent gives you dependency management, not the parent’s plugin configuration. That distinction matters in repositories where a company parent already controls the build.

**Key points**
- A starter adds dependency paths; a BOM supplies version rules.
- A direct declaration is not a complete list of what runs in production.
- Choose a starter for what the process does, not for every library it might use.
- A Maven parent can manage plugins; a BOM import does not import plugin management.

## Build a Small Orders Service

Start with the Maven build below as `pom.xml`. The parent version is the main version choice. Omit the Web MVC starter version because the parent makes Boot’s dependency management available. Java `25` selects the compilation target. Use JDK 25 for this lesson, or a compatible newer JDK that supports `--release 25`.

```mermaid
flowchart TD
    Parent["Boot parent"] --> Pom["Orders POM"]
    Pom --> Web["Web MVC starter"]
    Pom --> Plugin["Boot Maven plugin"]
    Web --> Libs["Runtime libraries"]
    Libs --> Jar["Executable JAR"]
    Plugin --> Jar
```

1. **Boot parent** contributes dependency and build defaults to the **Orders POM** through Maven inheritance.
2. **Orders POM** declares the **Web MVC starter** so Maven resolves the libraries that the service needs to serve HTTP.
3. **Orders POM** also declares the **Boot Maven plugin**. Its packaging job is separate from the starter’s dependency job.
4. **Web MVC starter** leads Maven to the **Runtime libraries**, including Spring MVC, the default embedded Tomcat stack, and Jackson.
5. **Runtime libraries** are inputs to the **Executable JAR**. This format carries dependencies alongside application classes rather than requiring separately installed copies.
6. The **Boot Maven plugin** repackages the ordinary build output into that **Executable JAR**, with a launcher that knows how to load it.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
                             https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>orders</artifactId>
    <version>0.0.1-SNAPSHOT</version>

    <properties>
        <java.version>25</java.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
            <!-- The parent supplies the version. -->
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

If your repository already has a parent, keep it and put this block at the project level. Use the same Web MVC dependency declaration. Your existing parent or project must configure the compiler for Java 25 and configure the Boot plugin and its `repackage` goal if you want the same executable JAR. Do not assume the BOM import replaces either configuration.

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
```

Use Gradle 9.1.0 or later in the Gradle 9 series for this Java 25 build. The following `build.gradle.kts` is an alternative to the Maven build, not a second build you have to run. `platform(...)` imports the BOM as **dependency constraints**: version requirements Gradle considers when it resolves a configuration. A **configuration** is a named set of dependencies or resolution rules, such as `runtimeClasspath`, which describes what the app needs when it runs. `platform(...)` does not mean every managed version is an immutable pin.

```kotlin
plugins {
    java
    id("org.springframework.boot") version "4.2.0"
}

group = "com.example"
version = "0.0.1-SNAPSHOT"

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

repositories {
    mavenCentral()
}

dependencies {
    implementation(platform("org.springframework.boot:spring-boot-dependencies:4.2.0"))
    implementation("org.springframework.boot:spring-boot-starter-webmvc")
}
```

An **application context** is the Spring container that creates and connects application objects called **beans**. `@SpringBootApplication` marks the entry class for Boot and tells Spring to look in its package and subpackages for application components. Place the entry class and controller under the same package so the controller is found.

Save this entry class in `src/main/java/com/example/orders/OrdersApplication.java`:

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

Save the controller in `src/main/java/com/example/orders/OrderController.java`. `@RestController` tells Spring MVC to write the returned value into the HTTP response body. The record represents the response; there is no database or persistence model in this example. The controller has no collaborators to inject.

```java
package com.example.orders;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {

    @GetMapping("/orders/{id}")
    public OrderSummary findOrder(@PathVariable("id") long id) {
        return new OrderSummary(id, "ACCEPTED");
    }

    public record OrderSummary(long id, String status) {
    }
}
```

Run the Maven build, start the resulting JAR, then run the request from a second terminal:

```bash
mvn clean package
java -jar target/orders-0.0.1-SNAPSHOT.jar
```

```bash
curl --fail --silent --show-error \
  --header 'Accept: application/json' \
  http://localhost:8080/orders/42
```

The response is a JSON object with numeric `id` equal to `42` and string `status` equal to `ACCEPTED`. You declared neither a server dependency by name nor a JSON converter bean. The starter made the relevant libraries available, and Boot configured the supported default web stack at application startup. The next section separates those two events.

**Key points**
- The Maven example uses one Boot version to manage the starter and Boot plugin.
- If you keep a different Maven parent, import Boot’s BOM and configure build plugins separately.
- The Gradle example uses Boot’s plugin for packaging and a platform dependency for version constraints.
- The executable JAR, not the starter declaration alone, is what you run.

## Under the Hood

There are two graphs in this example. The **dependency graph** records which artifacts require which other artifacts. Maven or Gradle works on it during the build. The **bean graph** records which Spring-managed objects depend on other objects. Spring builds it when the application starts. An edge in the dependency graph can make a class available to Spring, but it cannot create a bean by itself.

### Build Time: From a POM to a JAR

An **effective POM** is Maven’s model after it takes account of inheritance, active profiles, and other inputs such as imported dependency management. A **profile** is a named set of build settings that Maven applies when activated. The effective POM tells you what rules apply to your project. It is not a list of all the JARs packaged for runtime.

```mermaid
sequenceDiagram
    participant Dev as Developer
    participant Mvn as Maven
    participant Repo as Artifact store
    participant Pack as Boot plugin
    Dev->>Mvn: Run package
    Mvn->>Repo: Read parent and BOM POMs
    Mvn->>Repo: Read dependency POMs
    Mvn->>Mvn: Select versions and scopes
    Mvn->>Repo: Obtain selected JARs
    Mvn->>Mvn: Compile and build plain JAR
    Mvn->>Pack: Run repackage
    Pack-->>Dev: Write executable JAR
```

1. **Developer** runs `mvn package`. **Maven** builds the project model and runs the build work needed through the packaging stage.
2. **Maven** reads the parent and BOM POMs from the **Artifact store** to construct the effective model. Here the artifact store covers Maven’s local repository cache and the configured repositories it can use on a cache miss.
3. **Maven** reads dependency POMs from the **Artifact store**. These describe further dependencies, so Maven can discover transitive paths that do not appear in the application’s `pom.xml`.
4. **Maven** selects versions and scopes. A **scope** controls which stages can use a dependency. For example, a dependency declared with `test` scope is available to tests but is not an application runtime dependency.
5. **Maven** obtains the selected JARs from the **Artifact store** as needed. Reading a POM to resolve a graph is distinct from obtaining the compiled artifact.
6. **Maven** compiles the project with the compile classpath and assembles the plain application JAR. This is ordinary Maven build work; Spring has not started.
7. **Maven** runs `repackage` in the **Boot plugin** using the configuration provided by the Boot parent and the plugin declaration.
8. **Boot plugin** writes the executable JAR for **Developer**. In the default executable JAR layout, application classes and resources go under `BOOT-INF/classes/`, and dependency JARs go under `BOOT-INF/lib/`.

Version selection deserves its own check. Suppose a dependency asks for an older Jackson version than the one Boot manages. Maven applies applicable dependency management to transitive dependencies. Without an applicable rule, Maven’s usual conflict rule is to prefer the nearest dependency path; at equal depth, the first declaration wins. A version explicitly written on a direct dependency in your project can bypass the managed default. Gradle resolves conflicts differently, so inspect the result with the tool that actually builds your service.

### Runtime: From the JAR to a Response

A **class loader** locates compiled classes and resources for the JVM. An **auto-configuration** is a Boot-supplied Spring configuration that registers bean definitions when its conditions match. A **bean definition** is the recipe for a bean, not the constructed object. When you run the JAR, the JVM uses the JAR manifest to start Boot’s `JarLauncher`. The launcher sets up loading from the application classes and nested dependency JARs, then invokes your `main` method.

```mermaid
sequenceDiagram
    participant JVM as JVM
    participant Launch as JarLauncher
    participant Main as OrdersApplication
    participant App as SpringApplication
    participant Ctx as Spring web application context
    participant Server as Tomcat
    JVM->>Launch: Start executable JAR
    Launch->>Main: Invoke main
    Main->>App: Call SpringApplication.run
    App->>Ctx: Create context and register primary source
    App->>Ctx: Refresh
    Ctx->>Ctx: Process configuration and register additional bean definitions
    Ctx->>Server: Create embedded server in onRefresh
    Ctx->>Ctx: Initialize remaining eager singletons
    Ctx->>Server: Start connectors via WebServerStartStopLifecycle
```

1. **JVM** starts **JarLauncher** as the executable JAR’s manifest entry point.
2. **JarLauncher** makes the nested JARs available for class loading and invokes `OrdersApplication.main`. That method calls `SpringApplication.run`.
3. **SpringApplication** infers a servlet web application from the available classes and creates the **Spring web application context**, an `AnnotationConfigServletWebServerApplicationContext` in this example. It registers the primary configuration source before refreshing the context.
4. During refresh, the **Spring web application context** processes configuration and registers additional bean definitions, including the scanned controller. Boot’s `AutoConfigurationImportSelector` finds auto-configuration candidates from `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports` resources. Conditions constrain which candidates contribute definitions; the presence of suitable classes on the runtime classpath is one input.
5. The **Spring web application context** creates **Tomcat** in `onRefresh()` through a `ServletWebServerFactory` bean, implemented here by `TomcatServletWebServerFactory`. Boot removes Tomcat’s service connectors during this phase so creation does not open the application port.
6. The **Spring web application context** initializes the remaining eager singletons. A singleton is a bean shared within the container; an eager singleton is created during startup rather than on first use.
7. During `finishRefresh()`, Spring’s lifecycle processor starts `WebServerStartStopLifecycle`, which starts the web server and makes **Tomcat**’s connectors available to accept traffic. The application does not accept requests while the remaining eager singletons are still being built.

The context holds its bean definitions and singleton instances in its bean factory, a `DefaultListableBeanFactory`. The build tool’s dependency graph is not handed to this factory. Spring evaluates what the runtime class loader can find, plus the application environment and existing bean definitions. For example, including servlet and MVC classes allows Boot to configure a servlet web application; an unrelated library on the classpath does not automatically become a bean.

After startup, a Tomcat request-handling thread passes the HTTP request to `DispatcherServlet`, Spring MVC’s central servlet. `RequestMappingHandlerMapping` finds the controller method for `GET /orders/{id}`. `RequestMappingHandlerAdapter` invokes it with the converted path variable. Spring MVC uses an HTTP message converter to write the returned record as JSON using Jackson. Neither Maven nor Gradle is involved in that request, and the starter does not intercept it.

### See It Yourself

Inspect the rules, the selected dependencies, and the packaged files separately. Run the commands from the Maven project root after packaging.

```bash
mvn help:effective-pom
mvn dependency:tree -Dscope=runtime
jar tf target/orders-0.0.1-SNAPSHOT.jar | rg '^BOOT-INF/(classes|lib)/'
java -jar target/orders-0.0.1-SNAPSHOT.jar --debug
```

In the effective POM, find the managed Web MVC starter entry. In the dependency tree, follow the starter’s paths to Spring MVC and Tomcat. In the archive listing, look for the corresponding JARs under `BOOT-INF/lib/`. The `--debug` run prints Boot’s condition evaluation report; look under positive and negative matches to see which configuration conditions passed or failed in this particular application.

To see the server timing, set breakpoints in `ServletWebServerApplicationContext.onRefresh()` and `WebServerStartStopLifecycle.start()`. Run the application under a debugger on an unused port. The first breakpoint is in context refresh. The second is where Boot starts the web server after eager singleton initialization. Step through the second and then call `/orders/42` to connect that lifecycle step to the port you can reach.

**Key points**
- Maven reads metadata and selects artifacts; Spring reads classes and configuration and creates beans.
- The effective POM, resolved dependency tree, and executable JAR answer different questions.
- Boot creates the server during refresh and starts its connectors after eager singleton initialization.
- Once the app is running, Tomcat and Spring MVC handle requests without consulting the build.

## Production Failure Modes

A dependency problem often surfaces after the build that caused it. A test may cover only one request path, while a newly loaded class on a different path triggers `NoSuchMethodError` in production. An artifact may also work in an IDE but be missing from the packaged runtime. Diagnose from the deployable JAR back to the dependency declaration, not the other way around.

```mermaid
flowchart TD
    Fault["Deployment symptom"] --> Inspect["Inspect packaged JAR"]
    Inspect --> Missing["Library missing"]
    Inspect --> Version["Unexpected version"]
    Inspect --> Extra["Unexpected library"]
    Missing --> Scope["Check dependency scope"]
    Version --> Path["Find selection reason"]
    Extra --> Owner["Trace dependency paths"]
```

1. **Deployment symptom** is what you actually observed: a missing class, a missing method, an unexpected server, or another change after deployment. Use it to choose what to look for.
2. **Inspect packaged JAR** means opening the exact artifact deployed, not merely rebuilding locally and checking the new one.
3. **Library missing** means the expected artifact is absent. **Check dependency scope** to see whether it was available to tests or compilation but left out of the deployed runtime.
4. **Unexpected version** means the artifact is present but the version differs from what you expected. **Find selection reason** by inspecting the dependency path and applicable version rules.
5. **Unexpected library** means the build included an artifact you did not expect. **Trace dependency paths** to see whether it was declared directly or brought in transitively before deciding what to remove.

### Pinning One Library to Fix a Family

A **library family** is a set of related artifacts commonly upgraded together. Jackson core and databind are examples. If an advisory or an incident points to one family member, an attractive shortcut is to pin just that artifact. The example below is a build fragment to avoid; it is not a change to the working service.

```xml
<dependency>
    <groupId>tools.jackson.core</groupId>
    <artifactId>jackson-databind</artifactId>
    <version>3.0.0</version> <!-- One explicit pin bypasses Boot's default here. -->
</dependency>
```

The danger is the mixed set, not merely the presence of a version number. Boot and other libraries may have been built against APIs different from those in the pinned JAR. Managed companions can still resolve to another release. The build may pass because the incompatible call only occurs on a particular serialization or deserialization path.

Prefer an appropriate Boot upgrade when one addresses the problem. For this web-only application, keep the starter and let the Boot line own the Jackson version selection. If your application directly imports a Jackson type and your build conventions require a direct dependency, declare it without a version so that decision still comes from the managed set.

```xml
<dependency>
    <groupId>tools.jackson.core</groupId>
    <artifactId>jackson-databind</artifactId>
    <!-- No version: use Boot's managed version. -->
</dependency>
```

If a release deadline forces an override, identify the related artifacts in the resolved tree, verify the combinations you intend to ship, and test the packaged JAR on the affected path. Give the override an owner and a condition for removal. A successful compile does not establish runtime compatibility.

### Putting an Outbound Client on an Inbound Stack

Suppose an invoice importer uses `RestClient` to fetch invoices and writes them to a file. This is the wrong default for that process:

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-webmvc</artifactId>
    <!-- Wrong for a client-only job: adds the servlet web stack. -->
</dependency>
```

For that importer, choose the client starter instead. The orders service still needs Web MVC because it accepts inbound requests.

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-restclient</artifactId>
    <!-- Use this for the outbound client without an inbound server. -->
</dependency>
```

An extra starter can be more than extra bytes. If it makes Boot configure a server, the process has a port to bind and server threads and buffers to account for. Under load, an inbound request that waits on a slow downstream service occupies capacity until it finishes or times out. Replacing an unnecessary server starter prevents the client-only job from taking on that inbound role. It does not set client timeouts or make downstream calls cheaper.

### Letting Tests Stand In for Production

A compile classpath contains what source code needs to compile. A test classpath can add test libraries that are absent from the deployed runtime. A test passing does not prove that a JAR used during the test made it into `BOOT-INF/lib/`. Keep test-only dependencies in test scope and run a smoke test, a small exercise of the packaged application, against a path that uses the stack you care about. Here a JSON request to `/orders/42` tests more than a bare check that the process started.

To narrow a version investigation to Jackson databind, use the runtime view in your build tool. `dependencyInsight` is Gradle’s report for why a dependency was selected and which paths requested it.

```bash
mvn dependency:tree \
  -Dscope=runtime \
  -Dincludes=tools.jackson.core:jackson-databind
```

```bash
gradle dependencyInsight \
  --dependency jackson-databind \
  --configuration runtimeClasspath
```

**Key points**
- Inspect the exact packaged artifact before explaining a production class-loading error.
- Prefer a Boot upgrade over a one-artifact pin; verify related versions if an override is unavoidable.
- Keep client-only processes off the servlet stack unless they actually need to serve requests.
- Test the deployed shape of the app, not just the test classpath.

## What Starters and Dependency Management Are NOT

```mermaid
flowchart LR
    Decl["Starter declaration"] --> Graph["Artifact selection"]
    Graph --> Path["Classpath contents"]
    Path --> Conditions["Startup conditions"]
    Conditions --> Beans["Configured beans"]
```

1. **Starter declaration** contributes a dependency path to **Artifact selection**. It does not itself select every version on that path.
2. **Artifact selection** resolves which files are available and produces **Classpath contents** for the relevant build or runtime stage. A managed entry alone adds no file.
3. **Classpath contents** are an input to **Startup conditions**. Boot also considers configuration and existing beans; it is not executing the starter POM.
4. **Startup conditions** help determine which recipes are registered, and Spring creates **Configured beans** from those definitions. Resolving the artifact was necessary for this example, but was not enough to create the bean.

### A Starter Is Not Auto-Configuration

The starter is the dependency entry point. Auto-configuration is code that runs when Spring builds its context. Removing the starter while manually retaining the same relevant runtime libraries and configuration can leave the same auto-configuration eligible. Conversely, a starter alone does not guarantee that a particular bean will be created. Look at the conditions and existing beans before adding a second copy of a library.

### A BOM Is Not a Lockfile

A **lockfile** records selected dependency versions so future resolutions can reuse them. A BOM provides rules used as inputs to resolution. It does not record the complete resolved graph of your application, including libraries it does not manage. In particular, adding a new dependency can introduce requests that change what Gradle resolves even if the BOM line is unchanged. Compare resolved graphs when reviewing an upgrade rather than treating an unchanged BOM version as proof that runtime contents are unchanged.

### A Starter Is Not a Requirement for Every Library

If you need one utility library and no bundled setup, a direct dependency can be clearer. Use the managed version when Boot supplies one; choose and maintain an explicit version when it does not. For example, writing library code that uses Jackson directly need not turn that library into a web application by declaring the Web MVC starter. Let the deployable service choose its own server stack.

**Key points**
- Starters add libraries; auto-configuration decides what Spring configures.
- A BOM provides resolution inputs, not a complete record of the resolved application.
- Prefer a direct dependency when you need a library but not the stack around it.

## Putting It All Together

Think back to the orders team. They needed one inbound JSON endpoint. They selected the Web MVC starter, chose Boot `4.2.0` as their source of managed versions, and packaged the application with the Boot plugin. The controller does not carry the details of server setup or version selection. Those details are still inspectable in the build, the archive, and the startup report.

```mermaid
flowchart TD
    Need["Serve orders over HTTP"] --> Choose["Declare Web MVC starter"]
    Choose --> Align["Use Boot version rules"]
    Align --> Inspect["Inspect runtime dependencies"]
    Inspect --> Ship["Package and call orders endpoint"]
```

1. **Serve orders over HTTP** is the requirement. It includes an inbound listener and JSON output, not just an HTTP client.
2. **Declare Web MVC starter** puts the appropriate dependency paths in the build without a hand-written list of server and converter libraries.
3. **Use Boot version rules** aligns the managed dependencies with your selected Boot release. Keep explicit versions for cases the build actually needs you to own.
4. **Inspect runtime dependencies** verifies what the build selected and why. It is the step that catches a surprising transitive path or override before deployment.
5. **Package and call orders endpoint** verifies the artifact you intend to ship. Starting it and requesting JSON exercises the listener, routing, and response conversion together.

On the next dependency change, ask for evidence at the layer that changed. A new starter warrants a look at the runtime graph. A version override warrants an explanation of which other artifacts it affects. A Boot upgrade warrants starting the packaged app and exercising the request paths that use the upgraded stack. For this service, `mvn dependency:tree -Dscope=runtime`, the packaged JAR, and a request to `/orders/42` are small checks that answer different questions.

The practical decision is simple: pick a starter for a capability, pick a source of version rules, and verify the runtime you actually ship. When something fails, first decide whether the file is absent, the selected version is wrong, or Spring did not configure the expected bean. Each answer sends you to a different place to fix it.

**Key points**
- Start with the process’s job; choose the smallest dependency set that does it.
- Keep Boot-managed versions together unless you have a specific reason to override them.
- Verify the dependency graph, packaged artifact, and startup behavior at their respective layers.
