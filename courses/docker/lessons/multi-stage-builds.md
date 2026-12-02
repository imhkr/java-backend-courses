# Multi-Stage Builds

The `InvoiceApi` team ships one Java service. Its first Dockerfile installs Maven, copies in the repository, runs the build, and starts the packaged application. Everyone can build the image, and the service starts. Then someone asks a useful question during a release review: why are the source files and the build tool in the image that production pulls?

The team tries deleting the source directory and Maven’s downloaded dependencies in a later Dockerfile instruction. Those files disappear from the running container, but the image still contains the earlier layers that added them. A layer is a recorded filesystem change. A later layer can hide an earlier file from the running container without removing its bytes from the earlier layer.

Instead of trying to clean up the build environment, the team starts the runtime environment from a separate Java base image. The first part of the Dockerfile still runs Maven. The second part receives just the executable JAR, the archive that contains the application and what Spring Boot needs to launch it.

Now the release review has a short answer: Java and the executable JAR ship, including the application libraries packaged inside the JAR. Maven, the source checkout, and Maven’s local repository stay behind. The team can select the build target to reproduce a packaging failure without building the production image. To inspect the environment as an image when packaging fails, export a separate target that ends before the failing instruction.

**A multi-stage build uses multiple `FROM` instructions in one Dockerfile to build and assemble an image in separate stages, copying only the files the final stage needs.**

## The Build and Runtime Boundary

A base image supplies the starting filesystem for a stage, a named or unnamed part of a Dockerfile that begins with `FROM`. Think of each stage as having its own filesystem history. A stage can start from an external image or from an earlier stage. That choice determines whether it gets a fresh filesystem history or inherits the earlier stage’s contents.

For `InvoiceApi`, the build needs a Java Development Kit, or JDK, which includes the compiler, and Maven, which resolves dependencies, runs tests, and packages the application. The service itself needs a Java runtime and the packaged JAR. These are two different lists. A multi-stage Dockerfile lets each list determine the contents of its own stage.

```mermaid
flowchart LR
    A["Source and pom.xml"] --> B["Build stage"]
    C["Maven and JDK base"] --> B
    B -->|"Copies the JAR"| D["Runtime stage"]
    E["Java runtime base"] --> D
    D --> F["Release image"]
```
1. **Source and pom.xml** enter the **Build stage**. The source defines the service, and `pom.xml` defines how Maven builds it.
2. **Maven and JDK base** supplies the build tools to the **Build stage**, so they need not be installed on the machine invoking the build.
3. The **Build stage** produces the executable JAR. The **Runtime stage** copies that file, not the filesystem that produced it.
4. **Java runtime base** supplies the **Runtime stage** with the `java` executable and its supporting files. It does not inherit the Maven base.
5. The **Runtime stage** becomes the **Release image**, with both the JAR and the configuration that tells Docker how to start it.

`COPY --from=build` is the boundary. It reads the named paths from the filesystem produced by `build` and writes them into the current stage. In contrast, `FROM build` makes the entire build stage the starting point for the next one. Both are valid instructions. Only the first gives this service the separation it wants.

The JAR is also a contract. The build stage must place the right artifact at the agreed path, and the runtime stage must provide everything it needs to run. That contract is deliberately narrow for `InvoiceApi`. If a service also needs a native library or an external configuration file, add that requirement explicitly rather than copying the build directory wholesale.

This design has a cost: the team now maintains two base images, and a packaging change can break the handoff. If the image’s only job is to compile and test code in continuous integration, Maven and the JDK belong there. A separate runtime stage is useful when you also need to ship a different environment.

**Key points**
- Start the runtime stage from its own base image when you want an independent filesystem.
- Use `COPY --from` to define exactly which build outputs cross the boundary.
- Choose each stage’s tools for what that stage does, not for what the other stage needs.

## Build and Run InvoiceApi

Create `src/main/java/com/example/invoice/InvoiceApiApplication.java`. This small service returns a fixed response so you can verify that the image builds and starts without adding a database.

```java
package com.example.invoice;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class InvoiceApiApplication {
    public static void main(String[] args) {
        SpringApplication.run(InvoiceApiApplication.class, args);
    }

    @GetMapping("/status")
    public String status() {
        return "invoice-api ready";
    }
}
```

Use this `pom.xml` at the project root. The Boot Maven plugin packages the application as an executable JAR. The `finalName` gives the output a stable filename even when the project version changes.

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
    <artifactId>invoice-api</artifactId>
    <version>1.0.0</version>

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
        <!-- The Dockerfile copies this exact filename. -->
        <finalName>invoice-api</finalName>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

Add the following `Dockerfile`. The `AS` keyword gives each stage a name you can use in a cross-stage copy or on the command line. The last stage is the default output when you do not select another one.

```dockerfile
FROM maven:3.9-eclipse-temurin-25 AS build
WORKDIR /workspace
COPY pom.xml ./
COPY src/ ./src/
RUN mvn -B -ntp package

FROM eclipse-temurin:25-jre AS runtime
WORKDIR /app
# Copy the packaged application, not the workspace.
COPY --from=build /workspace/target/invoice-api.jar /app/invoice-api.jar
USER 10001:10001
ENTRYPOINT ["java", "-jar", "/app/invoice-api.jar"]
```

`WORKDIR` sets the directory for subsequent instructions. Maven runs in `/workspace`, where `COPY` places the POM and source. When the instruction executes, `mvn package` runs the default lifecycle through `package`: configured unit tests run in the earlier `test` phase, and the JAR is then packaged. Checks bound only to `verify` or later phases do not run. If BuildKit reuses the packaging result, neither Maven nor its tests run on that build. The example service has no test classes; in a real repository, choose a Maven phase that matches the checks you intend the build to run.

The second stage starts in `/app`. `USER 10001:10001` sets a numeric user and group for running the service; Java needs to read the JAR, not write to it. The JSON-array form of `ENTRYPOINT` tells Docker to run `java` directly, rather than through a command shell.

Add `.dockerignore` alongside the Dockerfile. For `docker build .`, the default build context is the project directory’s file tree made available to instructions such as an ordinary `COPY`. Inputs such as build secrets can be supplied separately. `.dockerignore` excludes matching paths from that context. It does not filter `COPY --from`, whose source is another stage’s filesystem.

```text
.git
target/
.idea/
.env
```

The explicit `COPY` instructions keep the build inputs easy to audit. The ignore file does a different job: it keeps local build output, Git data, and the local `.env` file out of the context. If you later use a broader `COPY`, revisit both lists instead of assuming the new copy is harmless.

```mermaid
flowchart LR
    A["Project root"] --> B["Build context"]
    B --> C["Build stage"]
    C --> D["invoice-api.jar"]
    D --> E["Runtime stage"]
    E --> F["Running service"]
```
1. **Project root** supplies the **Build context**, with `.dockerignore` excluding matching paths.
2. **Build context** supplies the files that the **Build stage** explicitly copies: `pom.xml` and `src/`.
3. **Build stage** runs Maven and writes **invoice-api.jar** to its own `target/` directory.
4. **invoice-api.jar** enters the **Runtime stage** through `COPY --from=build`, at `/app/invoice-api.jar`.
5. **Runtime stage** supplies the image for the **Running service**. Its entrypoint launches Java with the copied JAR.

Build from the project root. In `docker build`, the final `.` selects that directory as the context. The tag `invoice-api:local` gives you a convenient local name for the result.

```bash
docker build --tag invoice-api:local .
docker run --rm --detach --name invoice-api \
  --publish 127.0.0.1:8080:8080 invoice-api:local
docker logs --follow invoice-api
```

Once the logs show the application has started, stop following them with Ctrl-C. That stops the log command, not the detached container. Then call the endpoint and stop the container.

```bash
curl -fsS http://127.0.0.1:8080/status
printf '\n'
docker stop invoice-api
```

A successful request returns `invoice-api ready`. This verifies that the runtime JVM can launch the artifact the build stage produced. It does not verify that every build-only file is absent. For that, inspect the Dockerfile’s stage boundary and the contents of the actual release image.

**Key points**
- Give the Maven output a stable name and copy that exact file.
- `.dockerignore` filters the local context, not files generated inside a stage.
- A smoke test against the runtime image checks the packaging handoff, not the full image inventory.

## Under the Hood

You write `COPY --from=build /workspace/target/invoice-api.jar /app/invoice-api.jar`. Docker has to work out not only where the file is, but which operations must finish before that copy can run. With BuildKit, Docker’s build engine, the answer comes from a dependency graph: a set of operations connected by their required inputs.

```mermaid
sequenceDiagram
    participant C as CLI
    participant B as BuildKit API
    participant S as Solver
    participant F as Dockerfile frontend
    participant W as Worker
    participant X as Image exporter
    C->>B: Submit build request
    B->>S: Start solve with frontend and output options
    S->>F: Invoke Dockerfile frontend
    F->>S: Submit the selected target's LLB graph
    S->>W: Run required operations not satisfied by cache
    W-->>S: Return operation results
    S->>X: Export selected result and image configuration
    X-->>S: Return export metadata
    S-->>B: Return solve result
    B-->>C: Return build response
```
1. **CLI** submits the build request to the **BuildKit API** and makes local inputs available through the build session.
2. **Solver** invokes the **Dockerfile frontend**, which translates the recipe and submits the selected target’s LLB graph through the solver bridge. The runtime copy’s dependency on `build` is explicit in that graph.
3. **Solver** uses cached results where available and asks **Worker** to execute required operations that cannot be satisfied from cache. A dependent operation waits for its inputs.
4. **Worker** returns operation results to **Solver**. Filesystem results can feed later operations without being exported as named images.
5. **Solver** passes the selected runtime result and its configuration to the **Image exporter**. The build stage supplies the JAR but is not the selected image output.
6. **Image exporter** returns export metadata through the solve path, and **CLI** receives the build response from BuildKit. Exporting the image does not start the service.

### The recipe becomes a graph

The Dockerfile frontend is the component that interprets Dockerfile instructions. It expresses build operations in BuildKit’s Low-Level Build format, called LLB. The important data structure is a directed acyclic graph: operations refer to their inputs, and no operation can depend on itself through a chain of references.

In this example, the graph has a path from the Maven base and the local source to the filesystem result of `RUN mvn -B -ntp package`. It also has a path from the Java runtime base to the destination of the cross-stage copy. The copy needs both paths. The `build` name resolves to the result of the build stage, and the leading `/` in `/workspace/target/invoice-api.jar` means that the source path starts at that filesystem’s root.

The solver is the part of BuildKit that works out what needs to run. It follows the dependencies of the selected target instead of building every stage just because it appears in the file. If you select `--target build`, the runtime stage is unnecessary. If you select `--target runtime`, the build stage is needed because the JAR copy depends on it. Independent work can proceed concurrently; for example, preparing the runtime base does not require Maven to finish compiling the source.

### The worker runs Maven or reuses its result

A worker is the part of BuildKit that executes build operations and manages their filesystem results. For `RUN`, think in terms of processes and filesystem views, not threads corresponding to Dockerfile lines. The shell-form `RUN` invokes a shell in the build environment, and that shell runs Maven. Maven executes as a build process in the worker’s environment, not as a thread in the Docker CLI and not inside the eventual service container.

When the command succeeds, its filesystem result includes `target/invoice-api.jar` and the other changes still present in the stage filesystem when the instruction finishes. BuildKit can retain that result for later use. The solver can skip executing Maven if there is a matching cached result for the operation and its inputs. An edited Java file changes an input to the preceding source copy, so that earlier package result cannot stand in for a build of the edited source.

The final `COPY` reads the JAR from the build result and adds it to the runtime filesystem. It does not embed the build stage’s layers as dependencies of the release image. But do not confuse an image with a builder’s cache: the builder can still hold filesystem results from the build stage even when those results are absent from the release image.

### The exporter writes an image, not a running JVM

An image has filesystem layers and configuration. In this example, the filesystem comes from the runtime base plus changes made in the runtime stage. The configuration includes `/app` as the working directory, the numeric user and group, and the Java entrypoint. `USER` and `ENTRYPOINT` do not run Java at build time.

When you later run the image, Docker creates a container filesystem from those image layers with a writable layer above them. The container starts `java -jar /app/invoice-api.jar` as its main process. Only then does the JVM load the application and Spring Boot start the web server. No Maven process, builder filesystem, or BuildKit worker is required on the machine where that image runs.

### See It Yourself

Build the two targets under different tags. `--progress=plain` shows each build operation without an updating terminal display. Run the runtime build twice with unchanged inputs to see which operations are reused, then edit the response string and build again to see how the changed source affects the package step.

```bash
docker build --progress=plain --target build \
  --tag invoice-api:build .
docker build --progress=plain --target runtime \
  --tag invoice-api:local .
docker build --progress=plain --target runtime \
  --tag invoice-api:local .

docker image history invoice-api:build
docker image history invoice-api:local
docker image inspect --format '{{json .Config.Entrypoint}}' \
  invoice-api:local
```

Compare the histories. The build image has the Maven packaging step in its history. The runtime image has the cross-stage copy and its own base history, not the `RUN mvn` instruction. The inspect command shows the runtime entrypoint without starting Java. You deliberately exported the build image here to inspect it; the runtime build alone does not tag it as `invoice-api:build`.

**Key points**
- BuildKit solves a graph of dependencies for the selected target, not a list of unrelated stages.
- A cached filesystem result can supply the JAR without starting Maven on that build.
- The release image and the builder cache are distinct, with different contents and lifetimes.
- The exporter records how to run Java; `docker run` actually starts it.

## Production Pitfalls

The most common failure is not a complicated Docker bug. It is a stage boundary that looks narrow in review but is wide in practice. This Dockerfile has two stages, yet the final stage starts from the Maven workspace:

```dockerfile
FROM maven:3.9-eclipse-temurin-25 AS build
WORKDIR /workspace
COPY pom.xml ./
COPY src/ ./src/
RUN mvn -B -ntp package

# Wrong: inherits Maven, the workspace, and build layers.
FROM build AS runtime
RUN rm -rf /workspace/src /root/.m2
ENTRYPOINT ["java", "-jar", "/workspace/target/invoice-api.jar"]
```

The deletion hides files in the final filesystem view. It does not rewrite the inherited layers. Switch to an independent runtime base and a file-level copy:

```dockerfile
# Right: replace the runtime stage with an independent base.
FROM eclipse-temurin:25-jre AS runtime
WORKDIR /app
COPY --from=build /workspace/target/invoice-api.jar /app/invoice-api.jar
USER 10001:10001
ENTRYPOINT ["java", "-jar", "/app/invoice-api.jar"]
```

Be equally deliberate about the copy path. `COPY --from=build /workspace/ /app/` uses an independent base but still transfers source, build metadata, and any other workspace files present at that point. An exact path also makes a packaging change fail at build time if the expected JAR is absent, rather than letting a broad copy succeed and leaving the container to fail at startup.

```mermaid
flowchart LR
    A["Runtime stage"] --> B{"Inherits from build?"}
    B -->|"Yes"| C["Inherited build layers"]
    B -->|"No"| D{"Copies only needed files?"}
    D -->|"No"| E["Extra workspace files"]
    D -->|"Yes"| F["Narrow artifact handoff"]
```
1. Start at the **Runtime stage** and ask **Inherits from build?** by following its `FROM` chain through any intermediate stages.
2. If **Yes**, the runtime has **Inherited build layers**, even if a later command hides files they contain.
3. If **No**, check **Copies only needed files?** by reading the source paths in the cross-stage copy.
4. If **No**, the copy can add **Extra workspace files** even though the runtime base is separate.
5. If **Yes**, you have a **Narrow artifact handoff**: only explicitly selected build outputs cross into the release filesystem.

### Keep warm builds from hiding cold-build failures

A cache is storage for results or downloads you expect to reuse. Changing a copied Java file prevents reuse of the packaging result for the old source tree. Maven runs again if there is no matching cached result for the edited inputs. On a persistent builder, you can give Maven a cache mount: a writable directory attached for the duration of `RUN` whose contents are not committed to the stage filesystem by that instruction. Replace the original packaging instruction with this one:

```dockerfile
# Reuse Maven downloads without copying the repository into a layer.
RUN --mount=type=cache,id=invoice-api-maven,target=/root/.m2,sharing=locked \
    mvn -B -ntp package
```

The path assumes the build instruction runs as root in this Maven base. If you change the build user or Maven’s local repository path, update the mount target accordingly. This is a download cache, not a replacement for a declared dependency. The build must still work when the cache is empty, which is what a fresh worker may encounter.

`sharing=locked` lets only one writer use that mount at a time. That avoids concurrent writes to the same cache but can serialize packaging steps on a busy shared builder. If release jobs start queueing, distinguish time spent waiting for the cache from time spent compiling or downloading. A cache that makes one developer’s build faster can still reduce throughput when many jobs contend for it.

### Treat startup as part of the release

A separate runtime base is a second dependency to maintain. A tag is a name that can point at different image content over time; a digest identifies specific content. For a controlled release, record or pin the base-image digests and update them deliberately. Pinning keeps a rebuild from silently switching bases, but it does not make Maven dependencies immutable or keep the runtime up to date on its own.

Run a smoke test against the image you intend to release. If a dependency adds a native library, Java bytecode may still compile and package while the runtime fails on a different operating system or processor architecture. Check startup on the target platform. A warm build on a developer laptop is not evidence that a cold build or a rollout on that platform will work.

Keep runtime size and runtime capacity separate. A smaller release image can reduce the bytes a host with an empty cache must pull. It does not reduce the number of request threads or the amount of heap the service needs under load. If a rollout is slow, separate image download time from JVM and application startup time before changing the Dockerfile.

**Key points**
- `FROM build` inherits the build filesystem; deleting files later does not erase its earlier layers.
- Copy the exact release artifact rather than the workspace or a directory of build outputs.
- Cache mounts improve reuse, but empty caches and lock contention still matter.
- Test the exported image on the platform that will run it.

## What Multi-Stage Builds Is NOT

Multi-stage builds answer one question well: which outputs move from one environment into another? They are not a substitute for controlling secrets, checking the release image, or running the application with appropriate permissions.

```mermaid
flowchart LR
    A["Multi-stage boundary"] --> B["Selected files cross"]
    B --> C["Secrets need separate handling"]
    B --> D["Output still needs scanning"]
    B --> E["Runtime policy still applies"]
```
1. **Multi-stage boundary** controls what gets copied between the stage filesystems.
2. **Selected files cross** into the runtime stage. That selection does not inspect the contents of copied files or change how the service runs.
3. **Secrets need separate handling** because a credential can remain in build outputs or cached build data even if you do not copy its original file.
4. **Output still needs scanning** because the JAR and runtime base can contain vulnerable components.
5. **Runtime policy still applies** because the image boundary does not enforce how much privilege a running container receives.

### Not a way to erase secrets

Do not pass a private repository password as a Dockerfile `ARG` or `ENV` and assume that leaving Maven out of the final stage takes care of it. For private Maven repositories, use a build secret: an input exposed to a specific build instruction without being copied into the image by that mount. Replace the packaging instruction with the following only if the build needs a private Maven settings file.

```dockerfile
# Read the settings as a build secret, not as a copied file.
RUN --mount=type=secret,id=maven_settings,required=true \
    mvn -B -ntp -s /run/secrets/maven_settings package
```

```bash
docker build --secret id=maven_settings,src="$HOME/.m2/settings.xml" \
  --tag invoice-api:local .
```

The mount makes the settings file available to that instruction. You still have to ensure the tools do not print the secret or write it into another file or the JAR. Keep the secret file out of the context. If a credential has already leaked into a log or cached artifact, a new stage layout does not revoke it.

### Not a dependency scanner

The Spring Boot executable JAR contains libraries required by the application. Removing Maven from the release image does not remove those libraries. The Java runtime base also contains components you did not build. Scan the final image with a scanner configured to inspect application dependencies as well as base-image packages; inspecting only the filesystem outside the JAR misses part of what you ship.

### Not a runtime isolation policy

The stage boundary acts during assembly. At runtime, the service receives the user, mounts, network access, and privileges chosen for the container. Keep `USER 10001:10001` as a sensible default and verify how the deployment runs it. Using fewer files does not compensate for running with privileges the service never needed.

**Key points**
- Use build secret mounts and prevent tools from persisting or printing credentials.
- Scan what you ship, including the dependencies packaged inside the JAR.
- Set and verify runtime permissions independently of the Dockerfile’s stage layout.

## Putting It All Together

Start with the application’s runtime requirements, then work backward. `InvoiceApi` needs a compatible JVM and a readable executable JAR. Maven needs a JDK, a POM, and source files to make that JAR. With those lists written down, the Dockerfile has a straightforward shape: build in one stage, start fresh in the next, and copy the named artifact across.

Choose the target that answers your question. If you are debugging a compiler or dependency problem, build `--target build`. If you are checking what deploys, build `--target runtime` and run that image. In a release pipeline, use the image you tested as the release candidate rather than rebuilding it for publication. Rebuilding would ask the pipeline to trust a new result in place of the one it just verified.

```mermaid
flowchart LR
    A["Build runtime candidate"] --> B["Start candidate image"]
    B --> C{"Status check passes?"}
    C -->|"No"| D["Inspect logs and artifact"]
    D --> A
    C -->|"Yes"| E["Scan candidate image"]
    E --> F{"Meets release policy?"}
    F -->|"No"| D
    F -->|"Yes"| G["Publish tested image"]
```
1. **Build runtime candidate** exports the runtime target under a candidate tag. The build stage is an input, not the release output.
2. **Start candidate image** runs that tag with its own entrypoint and user settings.
3. **Status check passes?** asks whether the running candidate answers `/status` with the expected response.
4. If **No**, **Inspect logs and artifact** to distinguish a missing file, a bad JAR, or a startup failure. Correct the cause and return to **Build runtime candidate**.
5. If **Yes**, **Scan candidate image** to inspect the base and application dependencies in the same candidate.
6. **Meets release policy?** asks whether the scan result satisfies the team’s release criteria. If **No**, **Inspect logs and artifact** includes checking the scan findings and correcting the relevant base or application dependency before rebuilding.
7. If **Yes**, **Publish tested image** moves the checked candidate to the registry without repeating the build.

For a manual release, build and smoke-test the candidate as shown earlier, then tag that existing image for your registry. Replace `registry.example.com/team` with the registry and namespace you actually use, and run the push only after the candidate meets your release checks.

```bash
docker image tag invoice-api:local \
  registry.example.com/team/invoice-api:1.0.0
docker image push registry.example.com/team/invoice-api:1.0.0
```

If the next release adds a native library, a migration file, or a second executable, decide which process reads it and where it expects to find it. Add that path to the handoff explicitly and check it in the exported image. The useful property of the design is not how many stages it has. It is that you can explain why each shipped file is there.

**Key points**
- Work backward from what the running Java process needs.
- Debug the build target, but validate and publish the runtime target.
- Promote the image you tested instead of rebuilding it for release.
