# Testing, Quality and Packaging Plugins

On Monday, you change the minimum accepted parcel weight in a Spring Boot service. You run `mvn package`, see `BUILD SUCCESS`, and send the JAR to staging. The tests passed, but the service rejects every HTTP request with the new minimum.

The tests called the weight policy directly. They never sent a request to the packaged service, so they missed a mismatch between the Java method and the HTTP route. The build also produced a coverage report, but nothing required the changed code to meet a minimum.

You fix the route and change what counts as a passing build. A unit test checks the weight rule. A second test starts the actual JAR and exercises the route over HTTP. Maven then checks a coverage threshold before your team accepts the JAR.

The difference is not the number of tools. It is the order of the checks, the artifact each check examines, and whether a failure stops the build.

**Testing, quality, and packaging plugins are Maven extensions that run tests, enforce code standards, and turn build outputs into artifacts you can ship.**

## Decide What a Passing Build Means

A Maven *phase* is a named point in a build sequence. A plugin *goal* is a specific operation, such as running tests or repackaging a JAR. A *binding* tells Maven to run a goal in a phase. When you request a phase, Maven runs the phases leading up to it and the goals bound to those phases. The phase name alone does not add checks.

For the parcel service, a passing build needs three kinds of evidence. A *unit test* checks a small piece of behavior without starting the application. An *integration test* checks that pieces work together; here, it starts the executable JAR and makes a real HTTP request. A *quality gate* is a rule that makes the build fail when a measured result misses a threshold. Here, the rule is minimum line coverage for the weight policy, where line coverage measures which executable source lines ran.

```mermaid
flowchart LR
    T["test"] --> P["package"]
    P --> I["integration-test"]
    I --> V["verify"]
```
1. At `test`, Surefire runs unit tests against compiled code. A failure stops the build before it creates a new JAR.
2. At `package`, Maven creates a regular JAR and the Spring Boot plugin repackages it as an executable JAR. This is the file the integration test needs.
3. At `integration-test`, Failsafe runs the test that launches the executable JAR. It records ordinary test failures so the build can still reach any cleanup bound to `post-integration-test`, which is between this phase and `verify`.
4. At `verify`, Failsafe checks the recorded integration-test result, and JaCoCo reports coverage and enforces the threshold. If an earlier goal fails the build, later goals do not run.

Use `mvn test` for a quick answer about the weight policy. Use `mvn clean verify` when deciding whether to hand the artifact to someone else. `clean` is a separate lifecycle phase that deletes Maven's build output; it keeps old JARs, test reports, and coverage data from confusing the result. `verify` reaches all the configured checks without installing the artifact into your local Maven repository or publishing it to a remote one.

Do not put every rule behind a launched application. If you need to check that `100` grams passes and `99` fails, calling the policy directly gives a fast, precise failure. The HTTP test earns its cost by checking things the unit test cannot see: executable packaging, server startup, request mapping, and HTTP status translation.

**Key points**
- A phase selects how far Maven goes; a binding determines what Maven does on the way.
- Use `test` for fast feedback and `clean verify` to judge an artifact.
- Make each check prove something the cheaper checks cannot prove.

## Wire the Plugins and Write the Tests

Use this `pom.xml` in a single-module project. The Spring Boot parent supplies dependency and plugin management, which provides defaults without making every managed plugin run. The project sets Java 25 and JUnit 6.1.0 explicitly. It also pins JaCoCo, the tool that records which lines execute. The `prepare-agent` goal runs at `initialize` and sets a property containing JVM arguments; the two test plugins decide which test process receives them.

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
    <artifactId>parcel-rules</artifactId>
    <version>1.0.0</version>
    <properties>
        <java.version>25</java.version>
        <junit-jupiter.version>6.1.0</junit-jupiter.version>
        <coverageArgLine></coverageArgLine>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.junit.jupiter</groupId>
            <artifactId>junit-jupiter</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-surefire-plugin</artifactId>
                <configuration>
                    <argLine>@{coverageArgLine}</argLine>
                    <failIfNoTests>true</failIfNoTests>
                </configuration>
            </plugin>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-failsafe-plugin</artifactId>
                <configuration>
                    <failIfNoTests>true</failIfNoTests>
                    <systemPropertyVariables>
                        <parcel.jar>${project.build.directory}/${project.build.finalName}.jar</parcel.jar>
                    </systemPropertyVariables>
                </configuration>
            </plugin>
            <plugin>
                <groupId>org.jacoco</groupId>
                <artifactId>jacoco-maven-plugin</artifactId>
                <version>0.8.14</version>
                <executions>
                    <execution>
                        <id>attach-unit-test-agent</id>
                        <goals>
                            <goal>prepare-agent</goal>
                        </goals>
                        <configuration>
                            <propertyName>coverageArgLine</propertyName>
                            <includes>
                                <include>com/example/parcel/WeightPolicy</include>
                            </includes>
                        </configuration>
                    </execution>
                    <execution>
                        <id>enforce-policy-coverage</id>
                        <phase>verify</phase>
                        <goals>
                            <goal>report</goal>
                            <goal>check</goal>
                        </goals>
                        <configuration>
                            <includes>
                                <include>com/example/parcel/WeightPolicy.class</include>
                            </includes>
                            <rules>
                                <rule>
                                    <element>BUNDLE</element>
                                    <limits>
                                        <limit>
                                            <counter>LINE</counter>
                                            <value>COVEREDRATIO</value>
                                            <minimum>0.90</minimum>
                                        </limit>
                                    </limits>
                                </rule>
                            </rules>
                        </configuration>
                    </execution>
                </executions>
            </plugin>
        </plugins>
    </build>
</project>
```

The JAR packaging type is the default. Its lifecycle binds Surefire's `test` goal and the JAR plugin's `jar` goal. Declaring the Boot plugin activates the `repackage` execution configured by the Boot parent. Failsafe does not get an execution from JAR packaging. The Boot parent's plugin management defines a Failsafe execution with the `integration-test` and `verify` goals, so declaring the plugin activates it, just as with `repackage`. Each Failsafe goal supplies its default phase. Adding another execution with a different id would run the integration tests a second time.

The example's coverage gate is deliberately narrow. `BUNDLE` applies the ratio to the project classes selected for analysis. For `report` and `check`, the include matches `com/example/parcel/WeightPolicy.class` relative to the compiled output directory. The agent uses the suffixless class name `com/example/parcel/WeightPolicy` instead. The gate makes no claim about controller coverage or lines reached by the packaged application.

```mermaid
flowchart LR
    U["WeightPolicyTest"] -->|calls| W["WeightPolicy"]
    I["ParcelJarIT"] -->|launches with java -jar| J["Executable JAR"]
    J -->|runs in child JVM| A["Spring Boot application"]
    A -->|creates bean| C["ParcelController"]
    A -->|starts| S["Embedded HTTP server"]
    I -->|sends HTTP| S
    S -->|dispatches through Spring MVC| C
    C -->|calls| W
```
1. `WeightPolicyTest` calls `WeightPolicy` with boundary values. No HTTP server is needed to check the inequality.
2. `ParcelJarIT` launches the `Executable JAR` in a separate Java process. A bad manifest or a missing runtime dependency can fail the test before an HTTP request succeeds.
3. The Spring application context creates the `ParcelController` bean. The embedded server opens its port after singleton initialization.
4. `ParcelJarIT` sends HTTP requests to the embedded server. Spring MVC maps the requests to `ParcelController`, so the test checks the public path and status codes rather than Java return values.
5. `ParcelController` calls `WeightPolicy` to pick the HTTP response. The integration test checks that the controller passes the weight through and translates the decision correctly.

Put each public production type in its own file under `src/main/java/com/example/parcel/`. The HTTP contract is `204 No Content` for an accepted weight and `400 Bad Request` for a rejected weight.

```java
package com.example.parcel;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ParcelApplication {
    public static void main(String[] args) {
        SpringApplication.run(ParcelApplication.class, args);
    }
}
```

```java
package com.example.parcel;

import org.springframework.stereotype.Service;

@Service
public class WeightPolicy {
    public boolean accepts(int grams) {
        return grams >= 100;
    }
}
```

```java
package com.example.parcel;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ParcelController {
    private final WeightPolicy policy;

    public ParcelController(WeightPolicy policy) {
        this.policy = policy;
    }

    @GetMapping("/parcels/weights/{grams}")
    public ResponseEntity<Void> checkWeight(@PathVariable("grams") int grams) {
        if (policy.accepts(grams)) {
            return ResponseEntity.noContent().build();
        }
        return ResponseEntity.badRequest().build();
    }
}
```

Put both test files under `src/test/java/com/example/parcel/`. Surefire includes `*Test` by default; Failsafe includes `*IT`. These are compiled test-class naming conventions, not Java source filename rules or JUnit test categories. Maven compiles both files during `test-compile`, even when you stop at `test` and only Surefire runs.

```java
package com.example.parcel;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class WeightPolicyTest {
    @Test
    void acceptsTheMinimum() {
        assertTrue(new WeightPolicy().accepts(100));
    }

    @Test
    void rejectsOneGramBelowTheMinimum() {
        assertFalse(new WeightPolicy().accepts(99));
    }
}
```

The integration test asks the operating system for a free port by passing `--server.port=0`. The application writes the selected port to a temporary file using Boot's `ApplicationPidFileWriter` counterpart for ports, `WebServerPortFileWriter`. Register the listener already available in the executable JAR's Spring Boot dependencies by setting `context.listener.classes` on the child application's command line. The listener's default file is `application.port` in the child process's working directory. The test keeps that file and the process log in its own temporary directory.

```java
package com.example.parcel;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import static org.junit.jupiter.api.Assertions.assertEquals;

class ParcelJarIT {
    @TempDir
    Path workDirectory;

    @Test
    void packagedServiceHonorsTheWeightBoundary() throws Exception {
        Path jar = Path.of(System.getProperty("parcel.jar")).toAbsolutePath();
        Path log = workDirectory.resolve("service.log");
        Path javaExecutable = Path.of(System.getProperty("java.home"), "bin", "java");
        Process service = new ProcessBuilder(
                javaExecutable.toString(), "-jar", jar.toString(),
                "--server.address=127.0.0.1",
                "--server.port=0",
                "--context.listener.classes=org.springframework.boot.web.server.context.WebServerPortFileWriter")
                .directory(workDirectory.toFile())
                .redirectErrorStream(true)
                .redirectOutput(log.toFile())
                .start();

        try (HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(2))
                .build()) {
            int port = awaitPort(service, workDirectory.resolve("application.port"), log);
            assertEquals(204, status(client, port, 100));
            assertEquals(400, status(client, port, 99));
        } finally {
            service.destroy();
            if (!service.waitFor(5, java.util.concurrent.TimeUnit.SECONDS)) {
                service.destroyForcibly();
                service.waitFor(5, java.util.concurrent.TimeUnit.SECONDS);
            }
        }
    }

    private static int awaitPort(Process service, Path portFile, Path log)
            throws IOException, InterruptedException {
        long started = System.nanoTime();
        long budget = Duration.ofSeconds(30).toNanos();
        while (service.isAlive() && System.nanoTime() - started < budget) {
            if (Files.isRegularFile(portFile)) {
                String port = Files.readString(portFile).strip();
                if (!port.isEmpty()) {
                    return Integer.parseInt(port);
                }
            }
            Thread.sleep(50);
        }
        throw new AssertionError("Service did not start:\n" + Files.readString(log));
    }

    private static int status(HttpClient client, int port, int grams)
            throws IOException, InterruptedException {
        URI uri = URI.create("http://127.0.0.1:" + port + "/parcels/weights/" + grams);
        HttpRequest request = HttpRequest.newBuilder(uri)
                .timeout(Duration.ofSeconds(5))
                .GET()
                .build();
        return client.send(request, HttpResponse.BodyHandlers.discarding()).statusCode();
    }
}
```

Run the checks from the directory containing the POM:

```bash
mvn test
mvn clean verify
```

**Key points**
- Put fast tests under Surefire and tests that need the JAR under Failsafe.
- Pass the artifact path from Maven instead of guessing its name in test code.
- Use a dedicated port, bounded waits, and process cleanup for a launched service.
- State exactly which classes and processes your coverage gate measures.

## Under the Hood

`mvn clean verify` does not expand into a shell script. Maven builds an *effective POM*: the project model after parent inheritance, active profiles, and model defaults are applied. It then builds an execution plan from lifecycle bindings and plugin executions. The clean lifecycle removes old outputs. The default lifecycle then walks through its phases up to `verify`. Plugin goals execute in the Maven JVM. A goal can delegate work to another process, as Surefire does when it forks a JVM to run tests.

A *fork* is a child process started to run work outside the parent JVM. The default forked Surefire and Failsafe runs do not share a heap with Maven. The service process launched by `ParcelJarIT` has another heap again. Compiled files, reports, and process communication let these JVMs exchange results; ordinary Java objects do not cross their boundaries.

```mermaid
sequenceDiagram
    participant M as Maven
    participant C as JaCoCo
    participant S as Surefire
    participant P as Packaging
    participant F as Failsafe
    M->>C: Prepare agent property
    C-->>M: Set coverageArgLine
    M->>S: Run unit tests
    S-->>M: Unit-test outcome
    Note right of S: JaCoCo agent in the test fork writes target/jacoco.exec on normal JVM shutdown
    M->>P: Build and repackage JAR
    P-->>M: Main artifact now points to executable JAR
    M->>F: Run integration tests with parcel.jar
    Note right of F: Write target/failsafe-reports/failsafe-summary.xml
    M->>F: Read summary and enforce integration-test result
    M->>C: If Failsafe verification succeeds, report and check coverage
```
1. `Maven` calls `JaCoCo` during `initialize` to prepare agent arguments. This step does not attach an agent to Maven itself.
2. `JaCoCo` sets `coverageArgLine` on the project with a `-javaagent` option pointing to the agent JAR and a destination for execution data. Surefire reads that updated value later.
3. `Maven` calls `Surefire` after compiling main and test sources. `Surefire` launches a test JVM with the agent option and runs the unit tests through JUnit.
4. `Surefire` reports the outcome to `Maven`. The test process writes JaCoCo execution data on exit, and Surefire writes test reports. If a unit test fails, Maven stops and does not call `Packaging`.
5. `Maven` reaches `Packaging`: the JAR plugin archives the compiled application, and the Boot plugin repackages it with its runtime dependencies.
6. `Packaging` leaves the executable JAR at the project's main artifact path. The Failsafe configuration passes that same path to the integration-test JVM.
7. `Maven` calls `Failsafe` to run `ParcelJarIT`. The test forks the service process, sends the HTTP requests, and shuts the service down.
8. `Failsafe` writes an integration summary. Storing the outcome instead of immediately failing for a test assertion leaves room for lifecycle cleanup.
9. At `verify`, `Maven` asks `Failsafe` to read the summary and fail the build if the integration tests did not pass.
10. If that succeeds, `Maven` asks `JaCoCo` to generate the coverage report and compare the measured line ratio with `0.90`. There is no coverage check to pass merely by creating a JAR.

### From a Test Name to a Result

Surefire's `org.apache.maven.plugin.surefire.SurefireMojo` runs the unit-test goal. Its scan identifies candidates using filename patterns such as `**/*Test.java`. With the Jupiter engine available, Surefire uses its JUnit Platform provider, `org.apache.maven.surefire.junitplatform.JUnitPlatformProvider`. The provider uses the JUnit Platform `Launcher` to discover and execute tests. The Jupiter engine identifies `@Test` methods and runs them. A naming pattern gets a class considered; it does not turn plain methods into tests.

The special `@{coverageArgLine}` syntax is Surefire's late property evaluation. It reads the value when Surefire executes rather than depending on ordinary Maven property expansion that can happen before a preceding goal sets the value. The empty property in the POM gives the placeholder a valid fallback when agent preparation is skipped.

The JVM receives `-javaagent` at process startup. For this startup agent, the JVM calls JaCoCo's `premain` with an `Instrumentation` instance before invoking the test JVM's main method. JaCoCo registers a class-file transformer through `java.lang.instrument.Instrumentation`. As classes load, the transformer inserts *probes*: instructions that record whether execution reached particular points. JaCoCo keeps probe hits in memory and writes binary execution data to `target/jacoco.exec` when the fork exits normally. Later goals combine those hits with the compiled class files and their line information. This is why the report needs the same compiled classes that the test JVM ran.

### From Archive to Running Service

At `package`, `org.apache.maven.plugins.jar.JarMojo` builds the regular JAR from the project's compiled output. Spring Boot's `org.springframework.boot.maven.RepackageMojo` then uses its packaging tools to produce an executable archive. Application classes go in `BOOT-INF/classes/`, runtime dependency JARs go in `BOOT-INF/lib/`, and the manifest identifies both a launcher and the application entry point. For this layout, `java -jar` starts `org.springframework.boot.loader.launch.JarLauncher`, which makes the nested libraries available before invoking `ParcelApplication.main`.

`ProcessBuilder.start()` in the test starts a separate operating-system process. Boot binds the embedded server to an available loopback port, and the port-file listener writes the selected port when it receives the web server initialized event. The test reads that file before issuing the request, rather than sleeping for an arbitrary number of seconds. The file is a server-start signal, not proof that arbitrary application startup work or downstream dependencies are ready. This service has no extra readiness requirements.

Failsafe's `org.apache.maven.plugin.failsafe.IntegrationTestMojo` runs the integration tests. `org.apache.maven.plugin.failsafe.VerifyMojo` checks the summary in `target/failsafe-reports/failsafe-summary.xml`. The service JVM does not inherit the `-javaagent` option passed to Surefire. Even attaching the agent to Failsafe would instrument its test fork, not the service it starts. To cover service execution, you would need to attach an agent to the service JVM and account for its execution data separately.

### See It Yourself

Inspect the effective configuration, task order, test results, coverage data, and JAR contents. Inspect the effective POM independently. Run `mvn -X clean verify` to see the goal order and generate fresh outputs before listing the JAR and reports.

```bash
mvn help:effective-pom -Doutput=effective-pom.xml
mvn -X clean verify
jar --list --file target/parcel-rules-1.0.0.jar
ls target/surefire-reports target/failsafe-reports target/site/jacoco
```

In the debug log, look for Surefire's fork command and confirm it contains `-javaagent`. Compare the `test`, `repackage`, `integration-test`, and `verify` goal headers. In the archive listing, check for `BOOT-INF/classes/com/example/parcel/ParcelApplication.class` and nested libraries under `BOOT-INF/lib/`. For a negative check, change the controller's route while leaving the tests alone: `test` still passes, but the packaged-service check fails when it receives the wrong HTTP status.

**Key points**
- Maven builds the execution plan; plugin goals perform the work.
- An agent instruments one JVM, not that JVM's descendants.
- Failsafe separates running integration tests from enforcing their result.
- The Boot launcher and nested dependencies are what make the packaged artifact runnable.

## Keep the Build Honest Under Load

On a busy CI runner, process startup competes for CPU, memory, and disk with other builds. A fixed two-second sleep tests how quickly the runner happened to schedule your service. A readiness signal plus a deadline tests a condition you can name. Keep the deadline finite so a startup regression fails with useful logs instead of holding a worker until the entire job times out.

The same principle applies to ports and parallelism. If two test jobs both try port `8080`, one can fail to bind. Worse, a test can accidentally send requests to the other job's service. Let the operating system choose the port and use the port reported by the child you started. Before turning up test forks or Maven module parallelism, count the application JVMs those forks can start. Increase concurrency only if you have CPU and memory available; more forks can make builds slower when the runner starts paging memory or processes compete for CPU.

```mermaid
flowchart LR
    S["Service startup"] --> P{"Port value read before deadline?"}
    P -->|yes| H["Send bounded HTTP requests"]
    P -->|no| L["Fail with startup log"]
    H --> C["Attempt to stop service process"]
    L --> C
```
1. `Service startup` uses a separate working directory and requests an available loopback port to avoid collisions with other builds.
2. `Port value read before deadline?` polls while the child is alive and time remains. An empty port file does not satisfy the poll.
3. On `yes`, `Send bounded HTTP requests` checks the two weight decisions and gives each request a timeout.
4. On `no`, `Fail with startup log` reports what the service wrote before exiting or timing out, so you can distinguish a Boot failure from a slow runner.
5. Both paths attempt to stop the service in `finally`. The test escalates to forcible termination if the first wait times out, but it does not check whether the final wait confirmed exit.

The most common CI mistake is selecting the wrong stopping point. These commands answer different questions:

```bash
mvn clean package           # Wrong release gate: stops before the packaged-service test.
mvn clean integration-test  # Stops before lifecycle teardown and verification.
mvn clean verify            # Runs through verify; also require coverage outputs if coverage is mandatory.
```

Check that the quality gate can actually fail. JaCoCo can skip reporting or checking when its execution-data file does not exist. A successful build with no `target/jacoco.exec` is not evidence of measured coverage. The POM fails when either test runner finds no tests, but that does not prove the agent ran. If coverage is mandatory in CI, require its outputs as well as Maven's successful exit:

```bash
set -e
mvn clean verify
test -s target/jacoco.exec                 # Fail if the agent wrote no execution-data file.
test -s target/site/jacoco/jacoco.xml      # Fail if the coverage report was not produced.
```

Line coverage does not tell you whether both outcomes of a decision were exercised. `WeightPolicy` puts the entire decision on one source line, so one passing test can cover that line without testing the other result. Keep the two boundary assertions. If you need a metric for conditional outcomes, JaCoCo's `BRANCH` counter measures branches in the compiled bytecode; even that counter cannot tell whether `100` is the business-approved threshold.

**Key points**
- Bind the service to a free port and wait for a signal, not a fixed sleep.
- Use `verify`, not `package` or `integration-test`, as the release gate.
- Require coverage outputs if missing data must fail the build.
- Tune test concurrency for the runner's capacity and the number of child JVMs.

## What Testing, Quality and Packaging Plugins Are NOT

```mermaid
flowchart LR
    B["Maven build"] --> T["Test result"]
    B --> Q["Coverage result"]
    B --> A["Executable JAR"]
```
1. `Maven build` coordinates configured work. Its success means the configured goals completed without a build failure.
2. `Test result` describes the tests that ran. It says nothing about tests omitted by naming, excluded by configuration, or never written.
3. `Coverage result` describes execution of measured code. It does not show whether assertions caught an incorrect result.
4. `Executable JAR` is the binary artifact. Producing it does not verify it, publish it, or start a production deployment.

### Not a Test Discovery Guarantee

Naming a packaged-service test `ParcelJarTest` puts it in Surefire's default selection. It can run before the new JAR exists and fail on a clean machine, or it can use stale output if the file already exists and the path is supplied. Naming it `ParcelJarIT` selects it for Failsafe instead. A name that matches neither runner can silently exclude the class even when `failIfNoTests` is enabled, because other matching tests may still run. Inspect reports for the specific test you expect.

### Not Proof That the Rule Is Right

A quality gate enforces a measurable threshold. It cannot choose that threshold or decide what the application should do. A test that calls `accepts` and discards its return value can contribute line coverage. The assertions for `99` and `100` establish a behavior the metric alone cannot. Use the metric to spot missing execution, and use behavior tests to specify what the service owes its callers.

### Not a Deployment Pipeline

A packaged JAR may exist even after `verify` fails, because Maven created it earlier at `package`. A file in `target/` is not a release approval. If a later CI job uploads or publishes it, make that job depend on successful verification and transfer the exact file from that run. Do not rebuild in the publishing job and assume the rebuilt file is the one you tested.

**Key points**
- Test discovery, coverage, and packaging answer separate questions.
- Enforce both meaningful assertions and the metrics you actually need.
- Treat verification success, not file existence, as permission to hand off an artifact.

## Putting It All Together

Start with the smallest build that can tell you what went wrong. `mvn test` should catch a bad weight inequality. `mvn clean verify` should also catch a broken route, a JAR that cannot start, or a configured coverage rule that misses its target. When a check fails, go to the output from that check instead of increasing timeouts or rerunning the whole pipeline first.

```mermaid
flowchart LR
    D["Developer change"] --> F["Fast unit feedback"]
    F --> V["Clean verification and coverage-output checks"]
    V -->|fails| R["Read the failed goal, report, or output check"]
    V -->|passes| H["Hand off the verified JAR"]
```
1. `Developer change` changes application behavior or packaging configuration. Both can affect what users receive, but they can fail in different ways.
2. `Fast unit feedback` runs the small tests first while you edit. Fix a weight-policy failure at this stage without starting the web server.
3. CI runs `mvn clean verify` to rebuild the archive, test it, and apply the coverage gate. Before handing off the file, CI also checks that JaCoCo produced fresh, nonempty execution data and an XML report.
4. On `fails`, `Read the failed goal, report, or output check` directs you to Surefire for unit assertions, Failsafe for packaged HTTP checks, the test's startup log for process failures, JaCoCo for the coverage threshold, or the CI output checks for missing coverage files.
5. On `passes`, `Hand off the verified JAR` means use the exact `target/parcel-rules-1.0.0.jar` created in that run. No second packaging step is required.

The service is small enough that a single packaged smoke test pays for itself: it catches failures across the executable archive and HTTP wiring without putting every Java decision into an expensive subprocess. As the service grows, add unit tests for branching business rules, and add packaged tests when a failure can only be seen at a boundary the unit tests do not cross.

**Key points**
- Use the cheapest test that can catch each failure.
- Make `clean verify` the shared contract between local builds and CI.
- Ship the JAR that passed verification, not a later rebuild.
