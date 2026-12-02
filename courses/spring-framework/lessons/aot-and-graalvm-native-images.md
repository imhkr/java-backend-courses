# AOT and GraalVM Native Images

Your team runs a Spring Boot service that returns a shipping label. It spends most of the day running two replicas, but a carrier outage can bring a burst of requests when the carrier recovers. The platform starts more replicas, yet those replicas cannot help until Spring finishes starting and the readiness check succeeds.

On the JVM, the Java Virtual Machine that runs your application, each new process repeats work that did not change between replicas. Spring finds components, evaluates conditions that decide whether to include them, and works out how to construct them. The JVM can then compile frequently executed code to machine instructions as the process runs. That last step is called just-in-time compilation, or JIT compilation.

You try moving some of that work to the build. Spring writes code that describes how to register the beans it found, and GraalVM turns the application into an executable for the deployment platform. The next replica still constructs its service objects and starts its web server. It no longer has to rediscover the same bean definitions.

Then the executable starts, but the first label request fails. The service reads a template from the classpath, where Java applications look for packaged files. The file was present in the JVM build input, but GraalVM did not know to retain it in the executable. You add a declaration for the template and test the actual executable before promoting it.

**Spring ahead-of-time processing, or Spring AOT, generates application-context setup code and runtime metadata at build time, while GraalVM Native Image compiles reachable Java code and selected resources into a platform-specific executable.**

## Two Builds, Two Decisions

Start with the question that matters to the team: will an extra replica serve its first useful request sooner? For the label service, that means measuring from process launch through readiness to a successful label response. Comparing two “Started” log lines misses work such as container image pulls, readiness probe intervals, and initialization deferred until the first request.

Spring AOT and Native Image address different parts of that timeline. The Spring *application context* manages application objects called *beans*. A *bean definition* is a recipe for one of those objects: it can describe its type, scope, factory, and other settings. Spring AOT generates code to install and use those recipes. It does not serialize a running application context, and it does not replace Java code with machine instructions.

Native Image performs the second transformation. It starts from the application's entry point and follows code that can execute from there. This is called *reachability analysis*. The build assumes it can know the relevant code before the process starts, an assumption called the *closed world*. A class or resource can exist on the build classpath without being available through a dynamic lookup in the resulting binary. Spring can infer many of those lookups from bean definitions; application or library code must declare the ones it cannot infer.

```mermaid
flowchart LR
    A["Compiled application and dependencies"] --> B["Spring AOT"]
    B --> C["Generated setup and metadata"]
    A --> D["AOT JVM run"]
    C --> D
    A --> E["Native Image"]
    C --> E
    E --> F["Native executable"]
```
1. **Spring AOT** inspects the **Compiled application and dependencies** using the build-time environment.
2. **Spring AOT** produces **Generated setup and metadata**: code for setting up the context and declarations describing operations that need special treatment in a native build.
3. An **AOT JVM run** runs the **Compiled application and dependencies** on the JVM using the generated setup. This path helps separate a Spring setup problem from a native compilation problem.
4. **Native Image** receives both the **Compiled application and dependencies** and the **Generated setup and metadata**. It analyzes the compiled code and uses the metadata to account for operations it cannot always infer from calls alone.
5. **Native Image** writes a **Native executable** for a particular operating system and CPU architecture. Production runs that executable, rather than handing the application to a separately launched JVM.

That gives you two distinct adoption decisions. You can use the generated Spring setup on the JVM to isolate AOT behavior without changing the process runtime. You can also choose native deployment if it improves the outcome you care about enough to justify a slower build and a separate release artifact. A long-running service that rarely scales and depends heavily on JVM diagnostics might reasonably stay on the JVM.

There is also a deployment constraint: Spring AOT evaluates conditions that affect bean registration during the build. A *profile* is a named set of configuration choices that can include or exclude beans. If two profiles produce different bean definitions, changing the active profile at native launch does not rerun those registration decisions. Even if you never build a native executable, an AOT JVM run has that same constraint.

**Key points**
- Spring AOT generates context setup; Native Image compiles the executable.
- AOT fixes bean registration decisions at build time, not every value a bean reads.
- Compare time to the first useful response, not just startup log timestamps.

## Build a Label Service

The service has one endpoint, `GET /labels/{orderId}`. It reads a template from a packaged text file and prepends a configurable site name. The template makes resource reachability visible; the site name shows what can still vary at launch.

```mermaid
flowchart LR
    A["GET label"] --> B["LabelController"]
    B --> C["LabelRenderer"]
    D["Site setting"] --> C
    E["Packaged template"] --> C
    C --> B
    B --> F["Plain text response"]
```
1. **GET label** reaches **LabelController**, where Spring MVC binds the order ID from the URL.
2. **LabelController** calls **LabelRenderer** with that ID, leaving formatting out of the HTTP handler.
3. The **Site setting** supplies **LabelRenderer** with a prefix when Spring constructs the renderer. Changing the value does not change which beans exist.
4. **LabelRenderer** reads **Packaged template** when it handles the request. Reading it here makes a missing file observable after startup.
5. **LabelRenderer** returns the formatted string to **LabelController**, which sends it as a **Plain text response**.

Put the following classes in `src/main/java/com/example/labels/`, one file per public type. The application imports a resource declaration that you will add in a moment.

```java
package com.example.labels;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.ImportRuntimeHints;

@SpringBootApplication
@ImportRuntimeHints(LabelRuntimeHints.class)
public class LabelApplication {

    public static void main(String[] args) {
        SpringApplication.run(LabelApplication.class, args);
    }
}
```

```java
package com.example.labels;

import java.io.IOException;

import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class LabelController {

    private final LabelRenderer renderer;

    public LabelController(LabelRenderer renderer) {
        this.renderer = renderer;
    }

    @GetMapping(value = "/labels/{orderId}", produces = MediaType.TEXT_PLAIN_VALUE)
    public String label(@PathVariable("orderId") String orderId) throws IOException {
        return renderer.render(orderId);
    }
}
```

```java
package com.example.labels;

import java.io.IOException;
import java.nio.charset.StandardCharsets;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.io.ClassPathResource;
import org.springframework.stereotype.Component;

@Component
public class LabelRenderer {

    private final String site;

    public LabelRenderer(@Value("${shipping.site}") String site) {
        this.site = site;
    }

    public String render(String orderId) throws IOException {
        var template = new ClassPathResource("labels/default.txt");
        try (var input = template.getInputStream()) {
            var text = new String(input.readAllBytes(), StandardCharsets.UTF_8).stripTrailing();
            return site + ": " + text.replace("{orderId}", orderId);
        }
    }
}
```

Put the default setting in `src/main/resources/application.yml`. Put the template in `src/main/resources/labels/default.txt`.

```yaml
shipping:
  site: "Mumbai"
```

```text
Order {orderId}
```

The tempting first attempt is to make the template path a constant and assume GraalVM will keep the file. A constant passed to a Spring wrapper is not a declaration that the underlying class loader must be able to open the file. An ordinary JVM run can read the resource directly from the classpath, so that run is not a test of native resource inclusion.

```java
package com.example.labels;

import java.io.IOException;
import java.io.InputStream;

import org.springframework.core.io.ClassPathResource;

public final class UndeclaredTemplateLookup {

    public InputStream open() throws IOException {
        // Wrong as a native registration strategy: opening a file does not declare it.
        return new ClassPathResource("labels/default.txt").getInputStream();
    }
}
```

The right place to express the requirement is a *runtime hint*: a Spring declaration of what application code needs to access at runtime. `@ImportRuntimeHints` makes the registrar available to Spring's AOT processing. The registration below names the file without granting access to an entire directory of unrelated resources.

```java
package com.example.labels;

import org.springframework.aot.hint.RuntimeHints;
import org.springframework.aot.hint.RuntimeHintsRegistrar;

public class LabelRuntimeHints implements RuntimeHintsRegistrar {

    @Override
    public void registerHints(RuntimeHints hints, ClassLoader classLoader) {
        // Declare the exact classpath resource used by LabelRenderer.
        hints.resources().registerPattern("labels/default.txt");
    }
}
```

Use this Maven project file at `pom.xml`. The Spring Boot parent supplies the `native` profile and manages the plugin versions; the profile brings in the AOT processing needed for the native build. `spring-boot-starter-webmvc` supplies Spring MVC and the default embedded servlet server. Install a GraalVM distribution for Java 25 with `native-image`, a native compiler toolchain supported by that distribution, and Maven 3.9 or newer. Point `JAVA_HOME` to GraalVM and make its `bin` directory available on `PATH`.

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
    <artifactId>label-service</artifactId>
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

On Linux or macOS, build and launch the executable as follows. Stop any other instance using port `8080` first. Leave the service running and issue the request from a second terminal.

```bash
native-image --version
mvn -Pnative native:compile
SHIPPING_SITE=Pune ./target/label-service
```

```bash
curl --fail-with-body --silent --show-error http://localhost:8080/labels/412
```

The response body is `Pune: Order 412`. That one request checks both sides of the build boundary: the shipped file is available, and the already selected `LabelRenderer` reads the site name from the launch environment.

**Key points**
- A launcher environment variable can change bean input without changing bean registration.
- Declare dynamic resource access with a narrow hint where Spring cannot infer it.
- Run the native executable and exercise the code path that consumes the resource.

## Under the Hood

### Build-Time Context Preparation

The line `mvn -Pnative native:compile` requests a native build, but the context work starts before GraalVM compiles the executable. The Boot Maven plugin's `process-aot` goal launches a Java process for AOT processing. Boot's `SpringApplicationAotProcessor` uses the application's entry point to obtain its context for analysis. This is not a dry run in which no application code runs: application entry-point code and configuration analysis can execute in the build process. Do not put an external write before `SpringApplication.run` and expect AOT to skip it.

A `GenericApplicationContext` already owns its `DefaultListableBeanFactory` by the time Spring prepares it for AOT. The factory holds the bean definitions and, at normal runtime, manages object creation and lookup. AOT preparation runs bean-factory post-processors, which can inspect and change definitions before ordinary application singletons are created. In particular, `ConfigurationClassPostProcessor` processes configuration, leading to component scanning, imports, and the registration of bean definitions. This is where the label controller and renderer enter the model. It is not where a label request runs or a server opens a port.

```mermaid
sequenceDiagram
    participant Mojo as Boot Maven
    participant Proc as Boot AOT
    participant Gen as Spring AOT
    participant Ctx as Context
    Mojo->>Proc: Launch AOT JVM
    Proc->>Gen: Process ahead of time
    Gen->>Ctx: Prepare for AOT
    Ctx->>Ctx: Process bean definitions
    Gen->>Gen: Generate setup and hints
    Gen-->>Proc: Setup sources and metadata
```
1. **Boot Maven** launches the AOT JVM. **Boot AOT** runs with the application's compiled classes and dependencies and with the environment supplied to that build process.
2. **Boot AOT** obtains the context from the application's entry point and hands it to **Spring AOT**, which drives **Context** through AOT preparation instead of a regular server startup. It needs the processed bean definitions without putting a live server in the build.
3. **Context** runs definition processing. Scanning registers candidates; configuration processing evaluates conditions, so the bean definitions available for generation reflect the build environment.
4. **Spring AOT** then generates against that prepared context. Generation produces registration code and collects hints from framework contributions and application registrars such as `LabelRuntimeHints`.
5. **Spring AOT** yields setup sources and metadata to **Boot AOT**. They become build inputs, rather than a snapshot of objects from the AOT JVM.

At the framework level, `ApplicationContextAotGenerator` coordinates context generation. Its `processAheadOfTime` path calls `GenericApplicationContext.refreshForAotProcessing`. The latter is the preparation step shown in the diagram; the generator drives it and then produces the setup. One output is a class implementing `ApplicationContextInitializer`. Boot invokes it to apply the generated setup before refreshing the context. Generated code registers bean definitions and can supply explicit instance suppliers: functions Spring can call later to create instances. This avoids runtime configuration parsing and much of the work of discovering how to instantiate beans. Direct generated calls are used where possible; where supported operations still need reflection, the necessary access must be available at runtime.

Hints live in a `RuntimeHints` object during generation, organized by the kind of access being declared. Resource access, reflection, and dynamic proxies are different categories. *Reflection* is inspecting or invoking a Java type or member through runtime descriptors instead of a direct call. A *dynamic proxy* is an object created at runtime that implements interfaces and routes method calls to an invocation handler. Declaring a resource does not grant reflective access to methods, and declaring a proxy does not make arbitrary new interface combinations available. The native build consumes the serialized metadata, not the `RuntimeHints` object from the build process.

### Native Compilation and Process Startup

Next, Native Image analyzes the compiled application and generated setup together. A direct call from generated code gives the analysis a path to follow. A resource opened by name is a different kind of edge: the bytes may need to be included even though the name is not a Java method or field reference. Metadata supplies explicit information for that lookup. Native Image emits machine code, data, and the runtime support needed by the program, including memory management. The result still has Java objects and threads. It does not depend on a JIT compiler warming up the application's hot paths.

At launch, the executable starts a new process, and the main thread runs `LabelApplication.main` and `SpringApplication.run`. Boot uses the generated initializer to load the application definitions. Refresh still creates the infrastructure and the ordinary non-lazy singleton beans. A *singleton bean* here means one shared instance per bean definition in the owning factory, not one object shared among replicas. The factory invokes suppliers where the generated definitions provide them and resolves actual values, such as `shipping.site`, against the runtime environment as needed. Bean post-processing and applicable lifecycle callbacks still happen on actual objects.

For this servlet application, `ServletWebServerApplicationContext.onRefresh()` creates embedded Tomcat. Boot removes the connectors during that initialization, so constructing Tomcat is not the point at which the service begins accepting HTTP connections. Spring finishes building its non-lazy singletons, and during `finishRefresh()`, `WebServerStartStopLifecycle` starts the web server and the connectors open the port. Port binding still is not a substitute for the platform's readiness decision: it tells you that the process can accept connections, not that every dependency or request path works.

When the request comes in, a Tomcat request worker, rather than the startup thread, runs the Spring MVC dispatch and calls `LabelController`. The renderer asks the class loader for `labels/default.txt`. The hint matters here, not when the registrar runs: it made the bytes available in the executable so this runtime read can succeed. Without those bytes, the renderer can fail after the process has already started listening.

### See It Yourself

First run the generated setup on the JVM. From a clean build, list the AOT outputs and then launch the packaged jar with AOT enabled. The `spring.aot.enabled` system property selects generated Spring setup on the JVM; it does not turn the jar into a native executable.

```bash
mvn -Pnative clean package
find target/spring-aot/main -type f
java -Dspring.aot.enabled=true -jar target/label-service-0.0.1-SNAPSHOT.jar
```

Look for the generated application context initializer and the bean registration sources. Follow the initializer to the renderer registration, then inspect its instance supplier. Look separately for metadata containing `labels/default.txt`: the renderer's bean recipe and its file requirement are different outputs. On an IDE run of the AOT jar, set breakpoints in the generated initializer, the `LabelRenderer` constructor, and `LabelRenderer.render`. The first two are on the startup path; the third is hit when you call the endpoint. Compare that order with the native executable's successful request.

**Key points**
- Build-time processing creates bean recipes and metadata, not production singleton instances.
- Native Image follows direct calls and uses metadata for dynamic access it cannot infer.
- The generated initializer runs at startup; the controller and resource lookup run on the request path.

## Where Native Builds Fail Under Load

A process that starts successfully is not necessarily ready to take production traffic. A rare carrier, locale, or error response may use a resource or reflective constructor that the first smoke test never exercises. A missing file then looks like a bug in a single tenant or input rather than a broken deployment. Treat each such path as a requirement on the shipped executable, not just a unit test on the JVM.

```mermaid
flowchart TD
    A["Native replica"] --> B["Readiness check"]
    B -->|Fails| C["Inspect startup and dependencies"]
    B -->|Passes| D["Request matrix"]
    D -->|Fails| E["Trace the failing path"]
    D -->|Passes| F["Measure burst behavior"]
```
1. Start a **Native replica** and wait for its **Readiness check**, the platform's signal that it can route traffic to the instance.
2. If the **Readiness check** fails, **Inspect startup and dependencies**. Separate a process that exited from one blocked on initialization or failing the probe.
3. If the **Readiness check** passes, run the **Request matrix**, a set of inputs chosen to cover paths with different resources, libraries, or runtime configuration.
4. If the **Request matrix** fails, **Trace the failing path** to the actual lookup or call. A missing resource, rejected reflective access, and a downstream timeout require different fixes.
5. If the **Request matrix** passes, **Measure burst behavior**. Run the traffic pattern that justified native deployment and verify that the earlier readiness translates into more successful requests.

### Do Not Put Launch-Time Switches in the Bean Graph

Suppose a carrier outage requires switching the service to a backup label format with an environment variable. The wrong choice is to put a condition on the renderer bean if the deployment expects to change that choice without rebuilding. The condition below controls whether the bean definition exists, not whether a particular call returns the backup format.

```java
package com.example.labels;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class BuildTimeLabelSelection {

    @Bean
    @ConditionalOnProperty(name = "shipping.backup-enabled", havingValue = "true")
    public BackupFormat backupFormat() { // AOT decides whether this bean exists.
        return new BackupFormat();
    }

    public static final class BackupFormat {

        public String format(String orderId) {
            return "Backup order " + orderId;
        }
    }
}
```

For a value that should be set at launch, keep the bean definition stable and inject the setting into the object. The following renderer can replace the sample renderer's formatting policy when you wire it into the controller. Choose this version when both branches belong in the same artifact. It reads the setting at startup, not afresh on every request, so changing it still requires a process restart.

```java
package com.example.labels;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class LaunchTimeLabelSelection {

    private final boolean backupEnabled;

    public LaunchTimeLabelSelection(
            @Value("${shipping.backup-enabled:false}") boolean backupEnabled) {
        this.backupEnabled = backupEnabled; // Resolve the value when Spring creates this bean.
    }

    public String format(String orderId) {
        return backupEnabled ? "Backup order " + orderId : "Order " + orderId;
    }
}
```

### Measure What Moved

A smaller startup cost can make a system scale faster and still make a traffic burst worse. If newly ready replicas each open their own database pool, the database can face a wave of connection attempts. If all replicas fetch carrier credentials from the same service at startup, that service can become the bottleneck. Put a bound on concurrency where the work actually happens; do not rely on a slow Java startup as an accidental rate limit.

The sample reads the template on every request to make the failure easy to see. In a real service with one small immutable template, consider reading it once into memory during construction. You trade a small amount of startup work and retained memory for less per-request allocation and earlier detection of a missing file. Do not apply the same approach to a huge collection of locale templates without measuring the memory cost. The same principle holds for an expensive dependency check: doing it at startup exposes failure earlier but can tie readiness to a dependency that the service could otherwise tolerate losing.

Compare the JVM and native versions with equal CPU and memory limits and identical traffic. Record time to readiness, first successful response, memory at a comparable load, and request latency during both a burst and a steady interval. In particular, look at tail latency, such as the 99th percentile, which is the latency at or below which 99 percent of measured requests complete. Native startup avoids JIT warm-up, but it also forgoes runtime optimization based on the actual hot paths observed by a JIT. Faster startup does not tell you which variant wins at steady state. Include builder CPU, memory, and turnaround time in the decision; the work moved from replicas has to run somewhere.

**Key points**
- Conditions control build-time bean selection; injected values can control launch-time behavior.
- Readiness checks and native request tests catch different classes of failure.
- Compare latency and resource costs under the same limits, including downstream pressure.

## What AOT and Native Images Are NOT

```mermaid
flowchart LR
    A["Native executable"] --> B["Still starts Spring"]
    A --> C["Still needs runtime inputs"]
    A --> D["Still targets a platform"]
```
1. A **Native executable** **Still starts Spring**. Generated setup replaces some discovery work; it does not replace the lifecycle of a new application context.
2. A **Native executable** **Still needs runtime inputs**. The process receives the values, network access, and secrets that its objects need to operate.
3. A **Native executable** **Still targets a platform**. Its machine instructions and operating system dependencies have to match the deployment environment.

### Not a Snapshot of a Running Application

Spring AOT does not capture the renderer instance, a connected database pool, or threads from the build process. A new launch creates its own objects and connections. Native Image can initialize some classes during the build and include resulting objects in the executable's initial heap, the memory used for Java objects. That is a separate mechanism from Spring context generation. Do not move configuration reads, clock reads, or host-specific initialization into build-time class initialization to chase a startup number. You can accidentally preserve builder state that should have been determined for each running replica.

### Not a Ban on Reflection or a Way to Hide Secrets

Reflection can work when the needed types and members are available to the native program. The useful distinction is between a finite set of targets you can describe and a request-driven scheme that expects to load arbitrary new implementation classes after deployment. If a library discovers a known constructor through reflection, use its existing metadata or narrowly register the needed access. If the application expects to install arbitrary Java plugins into a running process, the JVM may be the better fit.

Likewise, a compiled executable is not a secret store. Packaged configuration, embedded resources, and objects captured at build time can contain data you did not intend to distribute. Give the build only the inputs it needs to decide the application structure. Supply deployment credentials to the running process through the same controlled channel you would use for a JVM service.

### Not a Portable Jar or a Guarantee of Better Throughput

A JVM jar can target multiple platforms if a compatible JVM and dependencies are available. A native executable is built for a target operating system and architecture. A binary produced on an Arm Mac is not a Linux x86-64 deployment artifact. For a Linux deployment, build and test on the Linux target or in a suitable builder for it, and verify any native library requirements against the final runtime environment.

Even on the right platform, choose the runtime that fits the workload. If you run a stable fleet of long-lived instances and startup contributes little to cost or recovery time, the JVM's optimization and operational tooling may be worth more than native startup savings. If bursts, short-lived jobs, or strict memory limits dominate, native is worth measuring. Neither result follows from the build succeeding.

**Key points**
- Spring AOT does not capture live bean instances or open connections.
- Native access can be dynamic within the set the build knows about.
- A native artifact needs a matching target and a workload-based reason to ship it.

## Putting It All Together

Use a release sequence that changes one variable at a time. First establish that the label service behaves correctly on a regular JVM. Next run its generated Spring setup on the JVM. If both runs pass but native fails, look at native-specific behavior, such as metadata, class initialization, or runtime libraries. If the AOT JVM run already fails, native compilation is a costly way to repeat the failure.

```mermaid
flowchart LR
    A["Regular JVM"] --> B["AOT JVM"]
    B --> C["Target native build"]
    C --> D["Native request checks"]
    D --> E["Canary comparison"]
    E -->|Budget met| F["Promote native"]
    E -->|Budget missed| G["Keep JVM"]
```
1. **Regular JVM** establishes the expected endpoint behavior and performance baseline. Move to **AOT JVM** to change the Spring setup without changing the process runtime.
2. If **AOT JVM** behaves as expected, produce a **Target native build** for the operating system and architecture that will run it.
3. Run **Native request checks** against that artifact. Cover configurable values and request paths that need resources or reflection.
4. Give the executable a **Canary comparison** by deploying it to a small share of production traffic alongside the JVM baseline. Use comparable limits and watch cold starts, latency, errors, and downstream saturation.
5. If the measured result meets the agreed performance and reliability budget, **Promote native**. If it misses, **Keep JVM** while you investigate or decide the added build cost is not justified.

For the sample, a minimal release check asserts the exact response rather than only checking for an HTTP success status. Run it with the executable started using `SHIPPING_SITE=Pune`; for an automated release, start that process as part of the job and wait for it to become ready before running the check. Repeat against the same binary launched with another `SHIPPING_SITE` value, and set `EXPECTED_SITE` to that value when running the check.

```bash
set -eu

base_url="${BASE_URL:-http://localhost:8080}"
actual="$(curl --fail --silent --show-error "$base_url/labels/412")"
expected="${EXPECTED_SITE:-Pune}: Order 412"

if [ "$actual" != "$expected" ]; then
    printf 'Expected "%s", got "%s"\n' "$expected" "$actual" >&2
    exit 1
fi
```

This check exercises the same URL binding, bean construction, configuration, and resource access that you intend to ship. It does not prove anything about sustained throughput or dependency behavior under load. Keep that distinction in the release notes: the request check verifies the artifact; the canary tells you whether deploying it was a good trade.

Make the build inputs explicit. Record the target platform, the GraalVM toolchain, and any build-time settings that change bean selection. Keep the JVM artifact available until the native variant meets the same operational requirements. The aim is not to make every service native. It is to move repeatable work out of startup when doing so helps you serve traffic sooner without making the service harder to operate.

**Key points**
- Use an AOT JVM run to separate Spring generation failures from native runtime failures.
- Verify behavior on the same native artifact you plan to deploy.
- Promote native only when it improves the measured outcome at an acceptable operating cost.
