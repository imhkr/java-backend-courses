# GraalVM Native Builds

Your shipping API spends most of its day handling traffic in three replicas. At the evening cutoff, the deployment platform asks for twenty. The new replicas start, but the platform cannot send them traffic until they are ready. For a while, the original three carry the extra load.

You measure from process launch to the first successful `/quotes` request. Part of the wait comes from starting Java and setting up Spring. Part comes from loading a carrier catalog. If the catalog were fetched from a slow service, compiling the application differently would not fix that part.

You build a second artifact from the same source. Instead of shipping a jar that runs on a Java Virtual Machine (JVM), you ship an executable for your deployment platform. Spring prepares the bean setup during the build, and GraalVM compiles the application before you deploy it.

The executable starts, but your first test misses a problem. `/quotes` works; `/quotes/carriers` fails because the carrier catalog is a classpath resource that the native build did not include. You register the specific file, rebuild, and run both requests against the executable. Now you can compare two artifacts that actually do the same work.

**A GraalVM native build compiles a Java application and the runtime code it needs into a platform-specific executable before deployment.**

## Decide What to Move to the Build

Ahead-of-time compilation, or AOT compilation, means translating code to machine instructions before the process starts. A JVM normally loads classes as it needs them and can use a just-in-time compiler, or JIT, to optimize frequently executed code using observations from the running application. GraalVM Native Image does its analysis and compilation during the build instead. The executable still has Java runtime services, including garbage collection, which reclaims memory that the application no longer uses. It does not launch a separate JVM to run your jar.

Spring AOT is a different operation. A Spring bean is an object managed by the application context, and a bean definition is the recipe Spring uses to create it. Spring AOT evaluates configuration and writes code that registers bean definitions and supplies creation logic. It also produces metadata for operations that Native Image cannot always infer from code. Spring AOT does not compile Java to machine code; Native Image does not decide which Spring bean should satisfy a constructor parameter. Both steps are needed for the build in this lesson.

Native Image uses a *closed-world assumption*: the code and runtime-accessible metadata it needs must be discoverable at build time. Reachability analysis starts from entry points and follows possible execution paths. Direct calls are usually straightforward to follow. Reflection, which inspects or invokes Java types at runtime, and resource lookup, which accesses packaged files by name, sometimes need explicit metadata. A *runtime hint* is Spring’s way to describe that access for the native build.

```mermaid
flowchart LR
    A["Boot application"] --> B["Compile Java and process resources"]
    B -->|"Package for the JVM"| E["Jar on a JVM"]
    B --> C["Spring AOT"]
    B -->|"Compiled application and resources"| D["Native Image"]
    C -->|"Compiled generated code and metadata"| D
    D --> F["Platform executable"]
```

1. **Boot application** is the same source code and dependency set for both builds. The two paths package and run it differently.
2. **Compile Java and process resources** prepares the classes and resources used by both paths. The JVM path packages them into a jar without requiring a native compiler; the native path uses them as inputs to Spring AOT and Native Image.
3. **Spring AOT** processes the application’s configuration and writes registration code and runtime metadata for the native path.
4. **Native Image** takes the compiled application, its dependencies, and the AOT output. It analyzes what can run and compiles code for the target platform.
5. **Jar on a JVM** needs a compatible JVM in deployment. That JVM can optimize hot paths using the workload it sees after launch.
6. **Platform executable** contains the compiled code and Java runtime support it needs. It still has operating-system and architecture requirements.

Choose native when startup time or memory use is a measured constraint: for example, when new replicas regularly arrive too late to absorb a burst. Keep the JVM build when it already meets the startup objective, when steady-state throughput is the limiting factor, or when an important dependency expects to load arbitrary new code at runtime. A smaller startup bill does not automatically justify a longer build, another release artifact, and more compatibility testing.

Separate process startup from service readiness when you measure. The server can bind its port before the platform marks the instance ready, and an application can accept a request before it can complete real work. Measure the event your users care about. For the shipping API, that is a successful quote request with the carrier catalog available, not merely a log line or an open socket.

**Key points**
- Spring AOT prepares Spring’s bean setup; Native Image produces the executable.
- Runtime hints describe access that static analysis cannot reliably discover.
- Start with a measurable deployment problem, not an assumption about native performance.

## Build a Native Shipping API

Build a small servlet application with two routes. `/quotes` returns a fixed quote so you can test the web stack without external services. `/quotes/carriers` reads a file packaged with the application. The second route gives you a concrete way to check a part of the application that a startup-only test would miss.

Use Maven with a Java 25 GraalVM distribution that provides the `native-image` command. The Spring Boot parent supplies configuration for the `native` Maven profile. Declaring the Boot plugin and the Native Build Tools plugin gives that profile the build participants it needs. The parent also manages the plugin versions used here.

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
    <artifactId>shipping-quotes</artifactId>
    <version>0.0.1-SNAPSHOT</version>

    <properties>
        <java.version>25</java.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
            <plugin>
                <groupId>org.graalvm.buildtools</groupId>
                <artifactId>native-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

Put the Java files under `src/main/java/com/example/shipping`. `ShippingApplication` is the configuration entry point. `@ImportRuntimeHints` connects the resource declaration to Spring AOT; it is not a request-time hook.

```java
package com.example.shipping;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.ImportRuntimeHints;

@SpringBootApplication
@ImportRuntimeHints(CarrierCatalogHints.class)
public class ShippingApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(ShippingApplication.class, arguments);
    }
}
```

`CarrierCatalog` opens a fresh stream for each call, reads it, and closes it. This is simple enough for a small teaching fixture. For a real catalog that never changes within a release, consider reading and validating it once during application initialization. That moves failure detection out of the request path, but also adds work to startup. A catalog that must change without a release belongs in an external source instead.

```java
package com.example.shipping;

import java.io.IOException;
import java.nio.charset.StandardCharsets;

import org.springframework.core.io.ClassPathResource;
import org.springframework.stereotype.Component;

@Component
public class CarrierCatalog {

    static final String RESOURCE_PATH = "shipping/carriers.txt";

    public String read() throws IOException {
        var resource = new ClassPathResource(RESOURCE_PATH);
        try (var input = resource.getInputStream()) {
            return new String(input.readAllBytes(), StandardCharsets.UTF_8);
        }
    }
}
```

The controller uses constructor injection: Spring passes the managed `CarrierCatalog` when it creates `QuoteController`. The quote response uses plain text so the example isolates the native resource lookup instead of introducing JSON binding as a second variable.

```java
package com.example.shipping;

import java.io.IOException;

import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class QuoteController {

    private final CarrierCatalog carrierCatalog;

    public QuoteController(CarrierCatalog carrierCatalog) {
        this.carrierCatalog = carrierCatalog;
    }

    @GetMapping(path = "/quotes", produces = MediaType.TEXT_PLAIN_VALUE)
    public String quote() {
        return "GROUND 1299 USD";
    }

    @GetMapping(path = "/quotes/carriers", produces = MediaType.TEXT_PLAIN_VALUE)
    public String carriers() throws IOException {
        return carrierCatalog.read();
    }
}
```

Create `src/main/resources/shipping/carriers.txt`:

```text
GROUND,Acme Parcel
EXPRESS,Northstar Air
```

Here is the wrong way to write the registrar. Registering a directory name as a resource pattern does not tell Native Image to include every file under it. This example compiles, and the JVM can still find the packaged file, which makes an ordinary JVM test a poor check for this mistake.

```java
package com.example.shipping;

import org.springframework.aot.hint.RuntimeHints;
import org.springframework.aot.hint.RuntimeHintsRegistrar;

public class DirectoryOnlyCatalogHints implements RuntimeHintsRegistrar {

    @Override
    public void registerHints(RuntimeHints hints, ClassLoader classLoader) {
        // The directory pattern does not match the catalog file.
        hints.resources().registerPattern("shipping");
    }
}
```

Use the exact resource path instead. The application imports this registrar, not `DirectoryOnlyCatalogHints`. Keep hints narrow: if the application needs one file, you do not have to include an entire directory of fixtures and test data.

```java
package com.example.shipping;

import org.springframework.aot.hint.RuntimeHints;
import org.springframework.aot.hint.RuntimeHintsRegistrar;

public class CarrierCatalogHints implements RuntimeHintsRegistrar {

    @Override
    public void registerHints(RuntimeHints hints, ClassLoader classLoader) {
        // Match the same classpath resource that CarrierCatalog opens.
        hints.resources().registerPattern(CarrierCatalog.RESOURCE_PATH);
    }
}
```

Set the application name in `src/main/resources/application.yml`. Keep deployment-specific values, such as credentials and service addresses, out of the resource hint and the catalog.

```yaml
spring:
  application:
    name: shipping-quotes
```

Check that Maven and `native-image` use the intended Java installation. Build the jar first, then build the executable with the native profile. Stop the JVM process before starting the native one if both use port `8080`.

```bash
mvn -version
native-image --version

mvn clean package
java -jar target/shipping-quotes-0.0.1-SNAPSHOT.jar

# After stopping the JVM process, build and launch the native artifact.
mvn -Pnative clean native:compile
./target/shipping-quotes
```

From a second terminal, run both requests against each artifact. `--fail-with-body` gives the smoke test a failing exit status for an HTTP error without hiding its response body. The quote request should return `GROUND 1299 USD`; the carrier request should return the two lines from the catalog.

```bash
curl --fail-with-body --silent --show-error http://localhost:8080/quotes
curl --fail-with-body --silent --show-error http://localhost:8080/quotes/carriers
```

```mermaid
flowchart LR
    A["HTTP client"] -->|"GET /quotes"| B["QuoteController"]
    A -->|"GET /quotes/carriers"| B
    B -->|"Fixed quote"| A
    B -->|"Read catalog"| C["CarrierCatalog"]
    C --> D["Packaged carrier file"]
    D -->|"File bytes"| C
    C -->|"Catalog text"| B
    B -->|"Carrier response"| A
```

1. **HTTP client** sends `GET /quotes`. Spring MVC routes it to **QuoteController**.
2. **HTTP client** also sends `GET /quotes/carriers` as a separate check of the catalog path. Spring MVC routes it to the other method on **QuoteController**.
3. For the first call, **QuoteController** returns the fixed quote to **HTTP client** through Spring MVC without accessing the catalog.
4. For the second call, **QuoteController** asks **CarrierCatalog** to read the file.
5. **CarrierCatalog** opens **Packaged carrier file** as a classpath resource. The hint makes the exact file eligible for inclusion in the native executable.
6. **Packaged carrier file** supplies its bytes to **CarrierCatalog** through an input stream.
7. **CarrierCatalog** decodes the bytes as UTF-8, closes the stream, and returns the catalog text to **QuoteController**.
8. **QuoteController** returns the carrier response to **HTTP client** through Spring MVC. This request verifies more than port binding or controller registration.

**Key points**
- Compare the same HTTP behavior in the jar and the executable.
- Register the exact classpath resource you open, not just its directory.
- Test the route that exercises dynamic access; a green startup is not enough.

## Under the Hood

### Build Time: Prepare Registration, Then Compile

When you run `mvn -Pnative clean native:compile`, Maven prepares the Java classes and resources and runs Spring Boot’s `process-aot` goal as part of the native build. The goal starts build-side processing on a JVM. The application entry point still calls `SpringApplication.run`, but that invocation is used to prepare AOT output, not to launch a server that accepts production traffic.

Spring builds the application’s bean definitions and evaluates conditions that determine which definitions belong in that context. A Spring profile is a named switch that can include or exclude configuration; a profile that changes those definitions matters at this point. With ordinary startup, Spring would process those definitions again as part of refreshing the context. AOT processing instead prepares code that can register the chosen definitions in a new context later. It does not save a running `QuoteController` or a connected server into the artifact.

`ApplicationContextAotGenerator` coordinates generation for the application context. `BeanFactoryInitializationAotProcessor` is the extension interface for AOT work on bean-factory initialization. The output includes generated Java source, supporting classes or resources as needed, and runtime-hint metadata. The generated application-context initializer implements Spring’s `ApplicationContextInitializer` interface. Its job is to apply the generated setup to a fresh context at launch.

During AOT processing, Spring finds `@ImportRuntimeHints` and invokes `CarrierCatalogHints.registerHints`. The `RuntimeHints` object records metadata in categories, such as reflection and resources. Here the registrar contributes one resource pattern. That information becomes native-image configuration; it is not a Java statement that will open the file at runtime.

Native Build Tools invokes Native Image with the compiled inputs. Native Image starts from entry points such as `ShippingApplication.main` and analyzes possible method calls and types. As analysis finds more reachable code, it follows the newly discovered paths. It then compiles code for the target architecture and links the executable. It also includes the resource data needed for configured classpath lookups. The catalog is available because its path was registered, not because the analysis sent a sample HTTP request.

```mermaid
sequenceDiagram
    participant M as Maven
    participant A as Spring AOT
    participant H as Hints registrar
    participant N as Native Image
    M->>A: Process application definitions
    A->>H: Collect resource hint
    H-->>A: Add catalog pattern
    A-->>M: Emit setup code and metadata
    M->>N: Pass compiled inputs
    N->>N: Analyze compile and link
    N-->>M: Write executable
```

1. **Maven** runs **Spring AOT** through the Boot plugin so the build can prepare the application’s bean registrations.
2. **Spring AOT** invokes **Hints registrar** because `ShippingApplication` imports `CarrierCatalogHints`.
3. **Hints registrar** adds the catalog pattern to the `RuntimeHints` supplied by **Spring AOT**. The same path is used by the resource reader.
4. **Spring AOT** emits setup code and metadata into the build output for **Maven**. This output describes how to assemble a context and what runtime access to retain.
5. **Maven**, through Native Build Tools, supplies **Native Image** with the compiled application, dependencies, and AOT output.
6. **Native Image** determines reachability, compiles machine code, and links the result. This build work does not run on a production request thread.
7. **Native Image** writes the executable as the result of the **Maven** build. That artifact is what you run in the deployment environment.

### Run Time: Create Objects, Bind the Port, Serve Requests

At launch, the operating system loads the executable and starts the process. The compiled Java entry point calls `SpringApplication.run` on the startup thread. Spring Boot creates a fresh servlet application context. That context inherits from `GenericApplicationContext`, whose constructor creates a `DefaultListableBeanFactory`. The generated initializer registers definitions in the new factory. The definitions are recipes in a registry, not the bean instances themselves.

During context refresh, `AbstractAutowireCapableBeanFactory` runs bean creation through `createBean` and `doCreateBean`. Generated code can supply the creation path for a bean, but Spring still manages its lifecycle. For this application, Spring creates a `CarrierCatalog` and supplies it to the `QuoteController` constructor. Those objects belong to this process. If you launch three replicas, you get three separate contexts and three sets of objects.

The ordering matters in a servlet application. During `onRefresh()`, Boot creates embedded Tomcat with its connectors removed. The factory finishes creating the regular non-lazy singletons before `finishRefresh()` starts `WebServerStartStopLifecycle`. At that point the server starts listening. AOT removes some setup work from the startup path; it does not make the server listen while the application is still assembling its singleton beans.

```mermaid
sequenceDiagram
    participant P as Process
    participant C as Context
    participant B as Bean factory
    participant T as Tomcat
    participant Q as Quote controller
    participant S as SpringApplication
    P->>S: Call SpringApplication.run from main
    S->>C: Create servlet application context
    C->>B: Construct DefaultListableBeanFactory
    S->>C: Apply generated initializer
    C->>B: Register generated bean definitions
    C->>T: Create with no open port
    C->>B: Create non-lazy singletons
    B->>Q: Construct with catalog
    C->>T: Start listening
    T->>Q: Dispatch through Spring MVC
```

1. **Process** starts the application entry point. `SpringApplication.run` creates **Context** on the startup thread.
2. **Context** receives the generated AOT setup, which registers bean definitions in **Bean factory**.
3. During refresh, **Context** creates **Tomcat** without opening the listening port.
4. **Context** asks **Bean factory** to finish creating the non-lazy singleton beans. A singleton here is one shared bean instance per definition in the owning factory.
5. **Bean factory** constructs **Quote controller** with the managed `CarrierCatalog`. No request has been served yet.
6. **Context** starts the web server lifecycle and **Tomcat** starts listening. This is the transition where the port opens, not when the controller is constructed.
7. **Tomcat** handles an incoming request on a server worker thread. It passes it to Spring MVC’s `DispatcherServlet`, which selects and invokes the mapped method on **Quote controller**. On the catalog route, that worker performs the classpath resource read.

### See It Yourself

The compiled AOT output is easier to inspect than native machine code. Build without cleaning afterward, then inspect the generated files. The first command lists the output; the second searches for the application’s bean names and resource path. Inspect the generated initializer and bean registration code alongside the resource metadata. They answer two different questions: how Spring creates the application components, and which file the executable needs to retain.

```bash
mvn -Pnative clean native:compile
find target/spring-aot/main -type f
rg -n 'QuoteController|CarrierCatalog|shipping/carriers\.txt' target/spring-aot/main
```

To observe bean creation and request dispatch separately, start the executable with logging for the bean factory and `DispatcherServlet`. Call both routes from another terminal. The bean factory logs appear during initialization; the servlet logs show request handling after the server can receive traffic. Turn the extra logging off for performance measurements so logging cost does not become part of the comparison.

```bash
./target/shipping-quotes \
  --logging.level.org.springframework.beans.factory.support=DEBUG \
  --logging.level.org.springframework.web.servlet.DispatcherServlet=DEBUG
```

**Key points**
- Build time produces bean registration code, runtime metadata, and machine code.
- Run time still creates bean instances and runs the web server lifecycle.
- Tomcat creation is not port binding; request dispatch follows server startup.

## Make the Artifact Safe to Deploy

The native compiler and linker target an operating system and architecture. A successful build on a developer’s macOS laptop does not produce an executable you can copy into a Linux container. Even on Linux, the executable’s required system libraries must be available in the deployment image. Treat the toolchain, target architecture, and runtime base image as part of the artifact contract. Run the smoke test in the same kind of environment that will run production traffic.

On a Linux build runner, `file` identifies the artifact’s format and architecture. `ldd` checks the shared libraries required by a dynamically linked artifact; run it on your own trusted build output in the intended Linux runtime environment, not on an untrusted download. These checks diagnose packaging problems. They do not validate request behavior, certificate trust, or file permissions.

```bash
file target/shipping-quotes
ldd target/shipping-quotes
```

```mermaid
flowchart TD
    A["Target build"] --> B["Runtime environment"]
    B --> C["Launch and Spring startup"]
    C -->|"Server listening"| D["Check both HTTP routes"]
    C -->|"Launch or startup failure"| F["Diagnose and rebuild"]
    D -->|"Both responses correct"| E["Workload comparison"]
    D -->|"Error or wrong response"| F
    F --> A
```

1. **Target build** produces the executable for the operating system and architecture that will run it.
2. **Runtime environment** supplies the actual libraries, permissions, certificates, and configuration for that target. Running in it catches assumptions a developer machine can hide.
3. **Launch and Spring startup** confirms that the operating system can launch the artifact and that Spring can start. Spring startup and port binding are separate milestones; a launch or startup failure goes straight to **Diagnose and rebuild**, and the HTTP checks verify that the running server can handle requests.
4. **Check both HTTP routes** runs requests that do meaningful work once the server is listening. In this example, exercise both the fixed quote and the catalog lookup.
5. A correct response moves the artifact to **Workload comparison**, where you measure whether it meets the operational objective.
6. An error or wrong response goes to **Diagnose and rebuild**. Separate launch failures, Spring startup failures, and route failures before changing the build.
7. **Diagnose and rebuild** returns to **Target build** when the fix changes code, hints, dependencies, or packaging. Repeat the checks on the replacement artifact.

### Control the Build Environment

The wrong way to handle deployment variation is to expect a runtime profile to add a bean excluded during AOT. For example, suppose a `partner` profile selects a different carrier adapter and is not active during the build. Starting with `--spring.profiles.active=partner` does not regenerate the definitions or compile a missing adapter into the executable. That is different from reading a new timeout or URL at startup.

```bash
# Wrong when partner changes the bean graph and was absent during AOT.
./target/shipping-quotes --spring.profiles.active=partner

# Right for a deployment value that does not change the bean graph.
./target/shipping-quotes --server.port=8081
```

For a fixed integration, build and test the intended bean graph explicitly. If an environment needs to switch between two integrations without rebuilding, keep both implementations in the graph and make the choice in application code using a runtime value. That flexibility costs code and test coverage: exercise both branches against the executable, including the one you expect to use only during a failover.

Never feed deployment secrets into the build to make the application look like production. Native Image can preserve objects created by code initialized at image build time in a region called the *image heap*. Do not broadly move class initialization to build time to save a few milliseconds. Code that reads environment variables, the clock, or the filesystem during initialization can capture the builder’s state rather than the deployed process’s state. Keep environment-specific work at runtime, and move initialization earlier only after you know exactly what the class does.

### Measure the Whole Cost

Under load, readiness can still be dominated by image pulls, CPU limits, remote connections, or application initialization. Native compilation does not make a synchronous catalog fetch nonblocking or increase the capacity of a downstream service. If twenty new replicas all open connections to a shared dependency, getting those replicas to that step sooner can even concentrate the burst. Include the dependency in a realistic scale-out test, not just a local process timer.

Measure cold launch to first successful request, memory under the deployment limit, and sustained throughput and tail latency. Tail latency is the response time of the slowest fraction of requests; use the same percentile and workload for both artifacts. Also measure build time and peak build memory. Use identical application versions, CPU and memory limits, and request mixes. A quicker cold start is not a win if the artifact misses the steady-state capacity target or cannot be produced reliably by your release pipeline.

**Key points**
- Build for the deployment target and run the executable in its intended runtime environment.
- Runtime configuration can change values, but it cannot restore a bean excluded during AOT.
- Measure startup, steady-state behavior, and build cost before committing to native delivery.

## What a Native Build Is NOT

```mermaid
flowchart TD
    A["Native executable"] --> B["Not a JVM deployment"]
    A --> C["Not a startup snapshot"]
    A --> D["Not a compatibility test"]
```

1. **Native executable** is a separate deployment artifact with its own startup and runtime characteristics.
2. **Not a JVM deployment** means it does not launch your app on a separate JVM, and the JVM’s usual JIT compilation and deployment tooling are not a drop-in match.
3. **Not a startup snapshot** means each process still creates its application context and runtime resources. Generated setup and preinitialized data are not a copy of a running service.
4. **Not a compatibility test** means successfully compiling or launching the executable does not prove that every runtime path works.

### Not a Jar With a Different Launcher

A jar keeps bytecode available for a JVM at runtime. A native executable ships machine code for a specific target. You cannot take a JVM startup command, replace `java -jar` with the binary name, and assume that every JVM flag, diagnostic agent, or profiler works the same way. Verify the particular operational capabilities you depend on before replacing the jar in production. If your incident response depends on a tool that cannot inspect the native process, account for that gap before migration.

### Not a Frozen Application Context

Spring AOT prepares recipes, not running beans. A client that opens a network connection does so in the deployed process, not once in the build for all future replicas. Likewise, the catalog route opens a stream at request time even though the catalog bytes were packaged earlier. If the application needs to contact a database before it is ready, native compilation does not remove that requirement. The useful question is which work disappeared from startup, not whether startup disappeared.

### Not Proof That Every Feature Works

The build can succeed without the file that a late request tries to open. The same pattern applies to a formatter that loads optional resources or an extension that selects a type by name from configuration. First ask whether the operation is predictable at build time. If it is, use a direct reference where practical or add metadata scoped to the actual operation. If it genuinely requires arbitrary new code supplied after deployment, keep that component on the JVM rather than piling on hints that cannot predict future inputs.

**Key points**
- An executable changes the deployment and diagnostics contract.
- The application context and live connections still belong to each running process.
- A successful build is evidence that compilation worked, not that every feature works.

## Putting It All Together

Keep the jar while you evaluate the executable. Build both from the same commit. Use JVM tests for fast coverage, then use a small executable-level suite for cases that can differ: representative routes, file access, configured adapters, and any third-party integration that relies on reflection. The native suite does not have to duplicate every unit test. It must cover the boundaries where the build changes what the program can access.

```mermaid
flowchart TD
    A["JVM baseline"] --> B["Target native build"]
    B --> C["Behavior checks"]
    C -->|"Fail"| D["Fix or keep JVM"]
    D -->|"Fix selected"| B
    D -->|"Keep JVM"| G
    C -->|"Pass"| E["Production-like load"]
    E -->|"Objective met"| F["Release native"]
    E -->|"Objective missed"| G["Release JVM"]
```

1. **JVM baseline** establishes both the expected behavior and the deployment metrics you want to improve.
2. **Target native build** produces the alternative artifact using a controlled Java toolchain and the intended target environment.
3. **Behavior checks** run real operations against the executable, including `/quotes/carriers`, which proves the resource arrived in the artifact.
4. A failure goes to **Fix or keep JVM**. Diagnose missing metadata, target incompatibility, or an unsupported design before deciding whether the change is worthwhile.
5. If you select a fix, return to **Target native build**. A fix to build-time inputs is not validated until you test a newly built artifact.
6. A passing behavior check moves to **Production-like load**. Measure cold scale-out and steady traffic with realistic resource limits and dependencies.
7. If the native artifact meets the objective without violating the other limits, **Release native** through your normal rollout process.
8. If it misses the objective, **Release JVM**. You have a working baseline and measurements that tell you what to investigate next.

For the shipping API, a release decision needs three pieces of evidence: the target executable launches in the production runtime, both quote routes return the same results as the jar, and new replicas become useful faster under the workload that caused the problem. If only the local startup timer improves, you have an interesting result, not yet a deployment reason.

Keep the resource registration in the codebase and the executable checks in the release pipeline. A dependency upgrade, new configuration branch, or packaging change can break a route that compiled and worked before. The durable outcome is not a native build that succeeded once. It is a build you can reproduce and an executable you know how to test, operate, and replace.

**Key points**
- Build the jar and executable from the same source so the comparison is meaningful.
- Gate native releases on behavior in the target environment and a measurable deployment benefit.
- Keep the JVM artifact when it remains the better fit for the workload.
