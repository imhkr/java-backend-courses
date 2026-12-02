# Containerizing with Buildpacks and Docker

The orders API works on your laptop. In production, the release team starts the same JAR with a different Java runtime, and it exits before it can listen on port 8080. The JAR tells you which application you shipped, but not which Java runtime, operating-system files, or startup command went with it.

You fix that by shipping an image: a package that contains the application, the files it needs to run, and settings such as its default startup command. The release team starts a container, which is an isolated process with a filesystem assembled from that image. Now the thing you test is the thing they deploy.

Then the team changes one line in the API. One image build downloads Java again; another reuses it and changes only the application files. Both produce a working container, but only one makes small releases cheap. To explain the difference, you need to know how the image was assembled.

Spring Boot gives you two routes. A buildpack is a program that detects what an application needs and contributes files or startup settings to its image. With a Dockerfile, you write the image assembly instructions yourself. The choice is about who owns those instructions, not whether the result can run with Docker.

**Containerizing a Spring Boot application means packaging the application, its runtime, and its launch settings into an image that a container runtime can start consistently.**

## Choose Who Owns the Build

An image is made of *layers*, ordered filesystem changes that a runtime combines into one view. The image also has a configuration document that records defaults such as the user and startup command. An image can share a Java runtime layer with other images without sharing their startup commands or application code.

Both routes in this lesson produce a container image. The difference is where the build decisions live. Buildpacks put those decisions in reusable programs selected by a *builder image*. A Dockerfile puts them in a file your team maintains. In both cases, keep application configuration that varies by environment outside the image.

```mermaid
flowchart LR
    App["Orders application"] --> BP["Buildpacks"]
    App --> DF["Dockerfile"]
    BP --> Image["Container image"]
    DF --> Image
    Image --> Run["Orders container"]
```
1. **Orders application** supplies the application to package. Here both routes start from the same executable Spring Boot JAR.
2. **Buildpacks** inspect the JAR and supply the runtime files and launch settings using the builder's selected programs.
3. **Dockerfile** instructions select a Java base image, copy the application files, and set the user and launch command explicitly.
4. **Container image** is the deliverable from either route. The two outputs need not contain identical files or metadata to run the same application.
5. **Orders container** starts from the chosen image. Values such as the host port are supplied when starting the container, not baked into it.

Start with buildpacks if your services fit a builder your organization already maintains. A central team can update the builder and runtime base without editing every service repository. The tradeoff is that a service owner must learn which buildpack made a decision and how to configure it. A builder upgrade can change more than one service at once, so test the new builder before making it the default.

Choose a Dockerfile when you need to own the filesystem layout, a particular operating-system package, or an explicit launch contract that the approved builder cannot produce. The tradeoff is ongoing maintenance: your team owns the base image updates, layer ordering, user permissions, and compatibility between build and runtime. A Dockerfile is not automatically smaller or faster; it gives you the controls to make those choices.

Use the same contract to evaluate both: the process runs without root privileges, responds on container port 8080, and starts from the same image that passed release verification. Those are testable properties. “Uses buildpacks” and “has a Dockerfile” are not.

**Key points**
- Both routes produce an image; they differ in who owns the assembly instructions.
- Buildpacks suit a shared platform standard; a Dockerfile suits requirements that need explicit control.
- Define the container’s runtime contract before choosing how to build it.

## Build the Same Service Both Ways

Use Maven with Java 25 and a running Docker Engine. The example exposes `GET /orders/status` and has no database, so a failed startup is easier to trace to the JAR, image, or runtime rather than an external service. Put this class in `src/main/java/com/example/orders/OrdersApplication.java`.

```java
package com.example.orders;

import java.util.Map;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }

    @GetMapping("/orders/status")
    public Map<String, String> status() {
        return Map.of("service", "orders", "status", "ready");
    }
}
```

Define the build in `pom.xml`. The Spring Boot Maven plugin turns the regular JAR into an executable archive that carries the application's dependencies and Boot's launcher. The image configuration names the buildpack output and requests the Java 25 runtime from the builder. `BP_JVM_VERSION` is an input to the Paketo Java buildpacks, not a Spring application setting.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>orders</artifactId>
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
        <finalName>orders</finalName>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
                <configuration>
                    <image>
                        <name>orders:buildpack</name>
                        <env>
                            <BP_JVM_VERSION>25</BP_JVM_VERSION>
                        </env>
                    </image>
                </configuration>
            </plugin>
        </plugins>
    </build>
</project>
```

Declare the port in `src/main/resources/application.yml`. This is the port inside the container; it does not reserve the same number on your laptop.

```yaml
server:
  port: 8080
```

### Route One: Buildpacks

Run `mvn spring-boot:build-image`. The goal runs packaging before building the image, so you don't need a separate `mvn package` first. It talks to Docker to run the builder and to make the resulting image available locally. You do not need to install the `pack` CLI for this route. Use a Paketo builder whose Java buildpack supplies Java 25 for the target architecture; a Java 25 installation on the Maven host cannot make up for a builder that lacks it.

```bash
mvn spring-boot:build-image
docker run --detach --name orders-bp \
  --publish 127.0.0.1:8080:8080 orders:buildpack
docker logs orders-bp
```

Wait for Boot's startup log before calling the endpoint. `--publish 127.0.0.1:8080:8080` forwards port 8080 on the host's loopback interface to port 8080 inside the container; the endpoint is not intentionally published to other machines.

```bash
curl --fail --silent --show-error http://127.0.0.1:8080/orders/status
docker stop orders-bp
docker rm orders-bp
```

### Route Two: Dockerfile

A *multi-stage build* uses one or more temporary build filesystems and copies only selected outputs into the final image. In this example the first stage extracts the Boot archive using its `jarmode=tools` command. The second stage starts from a Java runtime image and copies the extracted files. It does not receive the first stage's JDK or input JAR.

```dockerfile
FROM eclipse-temurin:25-jdk AS extract
WORKDIR /work
COPY target/orders.jar orders.jar
RUN java -Djarmode=tools -jar orders.jar \
    extract --layers --destination extracted

FROM eclipse-temurin:25-jre
WORKDIR /app
COPY --from=extract /work/extracted/dependencies/ ./
COPY --from=extract /work/extracted/spring-boot-loader/ ./
COPY --from=extract /work/extracted/snapshot-dependencies/ ./
COPY --from=extract /work/extracted/application/ ./
USER 10001:10001
ENTRYPOINT ["java", "-jar", "orders.jar"]
```

These directories are the layer groups in Boot's default layered archive. Each copy merges one group into `/app`; the extracted `orders.jar` is the launch archive, and the dependency files remain alongside it. The files only need to be readable by user `10001`. If the service later needs to write files, give it a specific writable path rather than making `/app` writable.

Place this `.dockerignore` next to the `Dockerfile`. The *build context* is the set of local files Docker can use for instructions like `COPY`. This build needs the packaged JAR, not the source tree, `.git`, or your entire `target` directory.

```dockerignore
**
!Dockerfile
!target/orders.jar
```

Build and start the Dockerfile version. It uses host port 8081 so you can compare it with the buildpack version without competing for host port 8080.

```bash
mvn package
docker build --tag orders:dockerfile .
docker run --detach --name orders-df \
  --publish 127.0.0.1:8081:8080 orders:dockerfile
docker logs orders-df
```

Once Boot reports startup, the following request should return the same service and status fields as the buildpack version. The JSON field order is not part of the contract.

```bash
curl --fail --silent --show-error http://127.0.0.1:8081/orders/status
docker stop orders-df
docker rm orders-df
```

```mermaid
flowchart LR
    Src["Orders sources"] --> Jar["Executable JAR"]
    Jar --> CNB["Builder assembles image"]
    Jar --> Extract["Docker extracts layer groups"]
    CNB --> BP["orders:buildpack"]
    Extract --> DF["orders:dockerfile"]
    BP --> HTTP["GET /orders/status"]
    DF --> HTTP
```
1. **Orders sources** compile and package through Maven into the **Executable JAR**, which contains the application and its dependencies.
2. The **Executable JAR** goes to **Builder assembles image** on the buildpack route. The builder supplies Java and the startup process; Docker receives **orders:buildpack**.
3. The same **Executable JAR** goes to **Docker extracts layer groups** on the Dockerfile route. The extraction stage provides files for the runtime stage, which becomes **orders:dockerfile**.
4. Docker starts one container from **orders:buildpack** and one from **orders:dockerfile**. The running applications serve **GET /orders/status**. Matching responses verify the behavior of this endpoint, not that the images have identical internals.

**Key points**
- `spring-boot:build-image` packages the application and runs a builder through Docker.
- The Dockerfile extracts Boot's layer groups without shipping the extraction JDK.
- Host port publishing is separate from the application’s listening port.

## Under the Hood

Image assembly and application startup happen at different times. At build time, tools decide which files and launch defaults belong in the image. At startup, the runtime uses those defaults to create a process; the JVM then starts Spring. Neither the buildpack detector nor the Dockerfile runs on incoming HTTP requests.

### From Maven Goal to Buildpack Image

The Maven goal `spring-boot:build-image` is implemented by `org.springframework.boot.maven.BuildImageForkMojo`, a subclass of the abstract `BuildImageMojo` that forks the Maven lifecycle up to the `package` phase. Maven runs its packaging work, including `repackage`, before the image build. The plugin sends the resulting archive to a build environment controlled through Docker. The image build uses the *Cloud Native Buildpacks lifecycle*: a set of executables that coordinate buildpack selection, caching, and export.

A builder image supplies the lifecycle, an ordered set of candidate buildpack groups, and a build environment. A separate *run image* supplies the base filesystem for the final application image. Keeping them separate means that a tool used to inspect or build the application need not become part of production.

```mermaid
sequenceDiagram
    participant Dev as Developer
    participant MV as Maven
    participant DK as Docker
    participant LC as Lifecycle
    participant BP as Buildpacks
    Dev->>MV: Run build-image
    MV->>DK: Prepare builder and archive
    DK->>LC: Start build lifecycle
    LC->>LC: Analyze prior image
    LC->>BP: Detect matching group
    BP-->>LC: Return build plan
    LC->>LC: Restore eligible layers
    LC->>BP: Build app and runtime layers
    BP-->>LC: Write layer files and launch process metadata
    LC-->>DK: Export application image
    DK-->>MV: Report build result
```
1. **Developer** asks **Maven** to run `build-image`. Maven first produces the executable archive so the builder has a concrete input.
2. **Maven** talks to **Docker** to prepare the builder and make the archive available in its build environment.
3. **Docker** starts the **Lifecycle** in that environment. These are build-time processes, separate from the JVM that will serve requests.
4. **Lifecycle** analyzes available previous image metadata. A first build can proceed without a previous image; a later one can use metadata to determine what may be reusable.
5. **Lifecycle** calls the candidate **Buildpacks** to detect a compatible group. The successful group returns a build plan: an agreement about which dependencies the selected buildpacks require and provide. If no group matches, the build fails before export.
6. **Lifecycle** restores eligible cached layer data and metadata so **Buildpacks** can avoid rebuilding or downloading inputs that still match.
7. **Lifecycle** calls the selected **Buildpacks** to build. They contribute runtime and application files plus *process types*, named launch commands that tell the final image how to start the app. Buildpacks can mark layers for build use, launch use, caching, or an applicable combination.
8. **Lifecycle** exports the application image to **Docker** for this local build. The final image uses the run image and the launch layers, not every file present during the build. **Docker** makes the result available locally, and **Maven** reports success or failure.

The important distinction is between a layer available during the build and a layer present at launch. For example, the Java runtime must be available at launch. A cached artifact that only helped construct a layer does not need to ship. The buildpacks declare these roles; the lifecycle uses the declarations to decide what to restore, what to cache, and what to export.

### From Dockerfile to Image

On the Dockerfile route, `docker build` uses BuildKit, Docker's build engine. The Dockerfile frontend translates the instructions into a graph of build operations and dependencies. The runtime-stage copies depend on the extraction stage, and extraction depends on the JAR and its stage's Java base image. BuildKit can reuse a prior result when the operation and the inputs relevant to its cache lookup match.

```mermaid
flowchart LR
    Input["Dockerfile and JAR"] --> Graph["BuildKit graph"]
    Graph --> Extract["Extract stage"]
    Extract --> Copies["Runtime copy steps"]
    Base["Java runtime base"] --> Copies
    Copies --> Config["User and entrypoint"]
    Config --> Result["Final image"]
```
1. **Dockerfile and JAR** supply the build instructions and application input. `.dockerignore` limits what other local files enter the context.
2. **BuildKit graph** represents operations and their dependencies. BuildKit can reuse a cached result instead of executing an operation again.
3. **Extract stage** runs Java in the JDK image to split the executable JAR into directories. Nothing in this stage ships just because it was present there.
4. **Runtime copy steps** put those directories in order on top of **Java runtime base**. They copy the selected outputs, not the entire extraction filesystem.
5. **User and entrypoint** set image configuration: use numeric user and group `10001`, and launch `java` directly with the extracted archive.
6. **Final image** contains the runtime filesystem layers and references the image configuration. It does not contain a running JVM.

An application code change invalidates the extraction step because the input JAR changed, even if the dependency files extracted from that JAR are unchanged. Those dependency files can still produce the same lower layer content. These are different kinds of reuse: skipping an operation during a build is not the same as avoiding an upload of content a registry already has. A registry is a service that stores and serves images; it stores layer data by content, not by the source file or instruction that produced it.

### From Image to Listening Port

When you call `docker run`, the engine prepares the image filesystem and a writable container layer, applies the user and networking settings, and starts the configured process. On the Dockerfile route, the JSON-array entrypoint invokes `java` without an intermediate shell. On the buildpack route, the Cloud Native Buildpacks launcher prepares the launch environment and starts the configured application process. The buildpack lifecycle is not rerun.

The Java process calls `OrdersApplication.main`, which calls `SpringApplication.run`. On the JVM's main thread, Boot refreshes its application context. In a servlet application, Boot creates the embedded Tomcat server during `onRefresh()` but removes its connectors there. A connector is the part that accepts network connections. During `finishRefresh()`, after the regular eager singletons have been built, `WebServerStartStopLifecycle` starts the web server and its connectors. Only then can Tomcat accept traffic and have its request threads handle `GET /orders/status`. Docker can report that the container is running well before that port opens.

### See It Yourself

Print build progress, then inspect image defaults and layer history. `--progress=plain` makes the BuildKit steps readable after the build completes. On the buildpack route, read the Maven build log for detection, restoration, build, and export. On the Dockerfile route, rebuild after changing only the response text, and compare the build log with image history. A rerun extraction step does not prove that every exported layer changed.

```bash
mvn spring-boot:build-image
docker build --progress=plain --tag orders:dockerfile .
docker image inspect orders:buildpack \
  --format '{{.Config.User}} {{json .Config.Entrypoint}}'
docker image inspect orders:dockerfile \
  --format '{{.Config.User}} {{json .Config.Entrypoint}}'
docker image history orders:dockerfile
```

To watch the boundary between process start and request handling, start `orders:dockerfile` again and compare the first application log lines with the time the HTTP request begins to succeed. If you are stepping through Boot in a debugger, put a breakpoint in `WebServerStartStopLifecycle.start` and another in `OrdersApplication.status`. The first observes server startup; the second is reached only when a request arrives.

**Key points**
- The lifecycle selects buildpacks, restores eligible layers, builds, and exports; the launcher starts the app later.
- BuildKit step caching and registry layer reuse save different kinds of work.
- A running container is not necessarily listening or ready to serve requests.

## Keep Releases Predictable Under Load

### Promote the Tested Image

A *tag* is a name that can be moved to another image. A *digest* is a content-derived identifier for an image manifest or image index. A manifest describes an image for a platform; an index can refer to manifests for several platforms. Promote by digest so that staging and production resolve the same published artifact. If you deploy an index on multiple architectures, test the platform images your fleet actually runs.

```bash
# Wrong: a later push can move this name to a different image.
docker pull registry.example.com/team/orders:latest

# Right: set ORDERS_IMAGE to the tested repository@sha256:... reference.
docker pull "${ORDERS_IMAGE:?Set the tested image digest reference}"
```

Three things need separate control: the inputs that build the JAR, the inputs that build the image, and the digest you deploy. The tutorial's base image tags are convenient for local work. For release builds, use approved base images pinned by digest. On the buildpack route, record the builder and run-image inputs as well. Pinning stops surprise changes; it also stops automatic patch uptake. Put updates on a schedule, rebuild, and test new images rather than assuming a running container acquires patches when a base tag moves.

### Budget Memory for the Whole Process

A container memory limit applies to more than the Java heap, the area where Java objects live. Thread stacks, class metadata, compiled code, and buffers can also consume memory. Under concurrent traffic, a service that appears fine at idle can exceed its container limit even while the heap is below its maximum. A Linux memory control group accounts for memory against the container's limit; the kernel can kill the process rather than giving Java a chance to report an `OutOfMemoryError`.

The following is a controlled comparison for the Dockerfile image. Both commands run in the foreground; stop the first before starting the second. The second heap limit is a starting point for a measurement, not a sizing recommendation.

```bash
# Wrong: the heap alone is allowed to reach the container limit.
docker run --rm --memory=512m \
  --env JAVA_TOOL_OPTIONS=-Xmx512m orders:dockerfile

# Better starting point: leave room for memory outside the heap.
docker run --rm --memory=512m \
  --env JAVA_TOOL_OPTIONS=-Xmx256m orders:dockerfile
```

With suitable `--publish` settings, drive representative traffic through a container with the intended CPU and memory limits. Use `docker stats` to observe the container and `docker inspect` to check whether Docker recorded an out-of-memory kill. Keep the test container after failure if you want to inspect it; `--rm` is useful for throwaway runs, not postmortems. If you use Paketo's JVM memory calculator, inspect the launch-time settings it computes before copying a manual heap override from a Dockerfile deployment. The goal is sufficient headroom under your load, not the same flags everywhere.

```mermaid
flowchart TD
    Load["Concurrent requests"] --> Mem["Total container memory"]
    Mem --> Limit{"Within the limit?"}
    Limit -->|Yes| Measure["Measure remaining headroom"]
    Limit -->|No| Kill["Kernel can kill Java"]
    Kill --> Check["Inspect the stopped container"]
```
1. **Concurrent requests** can raise allocation rates and increase the memory used by threads and buffers.
2. **Total container memory** includes heap and non-heap costs, so a heap-only chart cannot tell you how close the process is to the limit.
3. **Within the limit?** is the decision enforced by the container's memory controls, not a comparison with `-Xmx`.
4. On **Yes**, **Measure remaining headroom** under representative traffic; a single passing run does not show what happens during a busier interval.
5. On **No**, **Kernel can kill Java** if memory cannot be reclaimed. Then **Inspect the stopped container** for the recorded OOM state before assuming the exit was a Java exception.

### Keep Build Secrets Out of Layers

Deleting a file in a later image layer does not remove its bytes from a previous layer. This is wrong even if the command only reads the secret once:

```dockerfile
COPY repo-token /tmp/repo-token
RUN test -s /tmp/repo-token && rm /tmp/repo-token
```

If you later move a private download into a Docker build, use a BuildKit *secret mount*: a file exposed only to the build step that requests it. Keep this out of the tutorial Dockerfile, which resolves dependencies in Maven before invoking Docker. The example tests that the mount exists; a real consumer must also avoid copying or printing the secret. Pass `--secret id=repo_token,src=/path/to/repo-token` to `docker build` for a Dockerfile that contains the following instruction.

```dockerfile
RUN --mount=type=secret,id=repo_token,required=true \
    test -s /run/secrets/repo_token
```

**Key points**
- Promote the tested image by digest; update pinned build inputs on purpose.
- Size and test the whole JVM process, not just the heap.
- Never copy build credentials into an image layer, even if you delete them later.

## What Containerizing Is NOT

```mermaid
flowchart LR
    Img["Built image"] --> Test["Verify runtime behavior"]
    Test --> Trust["Check supply and privileges"]
    Trust --> Env["Add deployment settings"]
```
1. **Built image** gives you a deliverable, not evidence that the application serves traffic correctly.
2. **Verify runtime behavior** checks that the exact image starts, becomes usable, and runs within the intended limits.
3. **Check supply and privileges** reviews what came from the builder or base image and what access the resulting process has.
4. **Add deployment settings** supplies environment-specific ports, credentials, and limits without rebuilding the application.

### Not a Replacement for Runtime Tests

A successful build means the tools produced an image. It does not prove that a port is reachable, a non-root process can write to a mounted path, or an image runs on the target architecture. Start the final image and test the actual endpoint. Test under production-like limits when the change touches Java, the base image, or resource sizing. The example endpoint only proves the HTTP path works; it does not verify any downstream dependency.

### Not a Security Boundary by Itself

An image describes what to run, not how much authority the process receives. A numeric non-root user reduces the privileges of the process, but it does not compensate for a privileged container or a sensitive host mount. Buildpacks do not remove the need to review builder provenance, and a short Dockerfile does not make its base image trustworthy. Review the final image and the settings used to start it separately.

### Not a Reason to Build per Environment

Do not create separate application images just to swap credentials or a service URL. Apart from distributing configuration through more places, rebuilding for production means production receives a different image from the one tested. Keep `application.yml` defaults that apply everywhere, and supply environment-specific values at launch. The same image can use a different published port or memory limit without changing a byte of its layers.

**Key points**
- A successful image build is not a successful runtime test.
- Non-root image defaults help, but deployment privileges still matter.
- Change environment settings at launch; promote the same application image.

## Putting It All Together

For the orders API, choose buildpacks if your platform already supplies a Java 25 builder and a supported runtime base. Choose the layered Dockerfile if the service needs an image layout or runtime dependency that the platform's builder does not provide. Use both in this lesson to compare behavior, but pick one path to own in production. Two unmaintained release paths are worse than one understood path.

```mermaid
flowchart TD
    Need{"Approved builder fits?"}
    Need -->|Yes| BP["Build with buildpacks"]
    Need -->|No| DF["Build with Dockerfile"]
    BP --> Check["Run image and verify"]
    DF --> Check
    Check --> Pass{"Checks pass?"}
    Pass -->|Yes| Ship["Promote tested digest"]
    Pass -->|No| Fix["Fix image or settings"]
    Fix --> Check
```
1. **Approved builder fits?** asks whether the shared builder provides the Java version, architecture, and runtime files the service needs.
2. On **Yes**, **Build with buildpacks** and let the approved builder own the assembly decisions. On **No**, **Build with Dockerfile** and make your team responsible for those decisions.
3. With either output, **Run image and verify** its launch user, endpoint, and behavior under the resource limits you intend to use.
4. **Checks pass?** is the release decision. On **Yes**, **Promote tested digest** so downstream environments receive the verified image.
5. On **No**, **Fix image or settings** depending on the failure. Rebuild only if image inputs changed, then return to **Run image and verify** before promotion.

When a release fails, work in that same order. If the builder cannot detect or supply Java, look at the image build. If the image builds but `java` exits, inspect the entrypoint, launch user, and container logs. If the process stays up but requests fail, check the container port and whether Boot finished starting. If the port opens and failures appear only under concurrency, compare container memory and CPU usage with the limits. Each observation narrows the problem to a different part of the release.

**Key points**
- Choose one build route your team can maintain and debug.
- Verify the final image with the privileges and limits you intend to deploy.
- Promote by digest and diagnose failures at the stage where they first appear.
