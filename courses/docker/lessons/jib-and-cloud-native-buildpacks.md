# Jib and Cloud Native Buildpacks

The `orders` team has a Spring Boot service that passes its tests and runs from a JAR. To ship it, someone still has to maintain a Dockerfile: choose a Java runtime, copy the JAR, set the startup command, and keep those choices current. A one-line change to the service can also trigger a push of a large replacement JAR.

The team tries Jib first. Maven gives Jib the compiled classes, resources, and dependencies. Jib puts them in separate image layers, so an edit to `OrdersApplication` does not require rebuilding the dependency layer. In CI, Jib pushes the result without talking to a Docker daemon.

Another team wants the same Java runtime policy across Java services without configuring a Java base image in every repository. It uses Spring Boot’s image-building goal with a platform-approved builder. The builder supplies the tools that inspect the application and decide how to package it.

Both teams still ship an ordinary container image. The difference is who decides what goes into it, which parts can be reused, and what the build machine needs to do the work.

**Jib assembles a Java container image from build outputs and a base image, while Cloud Native Buildpacks use a builder’s detection and build rules to turn application inputs into a runnable image.**

## Choose Who Owns the Image Build

A container image has an ordered set of filesystem layers, an image configuration, and a manifest. A *layer* records filesystem changes. The *configuration* records defaults such as the command to start. The *manifest* references the configuration and layers by *digest*, a hash of their bytes. A registry stores those objects and lets you refer to the resulting image by a tag or digest.

Jib starts from a Java project whose build already knows which dependencies to use. You select a *base image*, the starting filesystem and configuration, then Jib adds the application files and sets up the Java launch. This is useful when the application team wants to control the runtime base and has no need for a general-purpose image build system.

Cloud Native Buildpacks separate the **builder image** from the **run image**. The builder image is the build environment: it contains build tools, buildpacks, and the *lifecycle*, which coordinates the build. A *buildpack* is a program that detects an application requirement and contributes files or configuration to satisfy it. The run image is the base of the final application image. With a typical Java builder, a buildpack contributes the Java runtime as a layer on top of that run image. The builder itself does not get shipped.

```mermaid
flowchart LR
    A["Orders application"] --> M["Maven outputs"]
    M --> J["Jib"]
    B["Java base image"] --> J
    M --> P["Boot package"]
    P --> S["Boot plugin stages extracted archive contents"]
    S --> L["Buildpack lifecycle"]
    T["Builder image"] --> L
    R["Run image"] --> L
    J --> I["Runnable image"]
    L --> I
```
1. **Orders application** goes through Maven, which resolves dependencies and compiles the code to produce **Maven outputs**.
2. **Maven outputs** give **Jib** the application files, while **Java base image** gives it the starting layers and runtime.
3. **Maven outputs** also feed **Boot package**, which assembles an executable archive for the buildpacks route.
4. The **Boot plugin** stages the archive’s extracted contents in the workspace for the **Buildpack lifecycle**. **Builder image** supplies the lifecycle and buildpacks; **Run image** supplies the base for the exported application image.
5. **Jib** and **Buildpack lifecycle** each produce a **Runnable image**. They are alternatives, not stages in the same build.

Choose Jib if you want a Maven-to-registry path without a Docker daemon and can express the image as a Java runtime plus files. Choose Buildpacks if you want a platform team to publish tested combinations of build logic and runtime dependencies that several teams can adopt. That standardization has a cost: if detection fails or the builder downloads an unexpected dependency, you need to understand the builder’s behavior as well as Maven’s.

Keep a Dockerfile when the build genuinely needs custom operating-system setup or a sequence of build commands neither approach can express cleanly. Jib can copy extra files, but it does not execute arbitrary `RUN` instructions. Buildpacks can express custom build logic, but maintaining a custom buildpack for one service is a different commitment from maintaining a short Dockerfile.

**Key points**
- Jib starts from Maven’s Java build outputs and a Java base image.
- Buildpacks apply rules from a builder image and export onto a separate run image.
- Both produce a runnable container image; they differ in how they produce it.

## Build the Same Service Both Ways

Use a minimal HTTP service to make the comparison about the build. Save this class as `src/main/java/com/example/orders/OrdersApplication.java`:

```java
package com.example.orders;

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
    public String status() {
        return "orders ready";
    }
}
```

Use this `pom.xml`. The Jib version and Java base tag make the example concrete; the tag is not an immutable production pin. Spring Boot’s `repackage` goal creates the executable archive used by the Buildpacks route. Jib’s default *exploded* mode uses separate class, resource, and dependency files rather than copying that archive as one file.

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
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
                <configuration>
                    <image>
                        <env>
                            <BP_JVM_VERSION>25</BP_JVM_VERSION>
                        </env>
                    </image>
                </configuration>
            </plugin>
            <plugin>
                <groupId>com.google.cloud.tools</groupId>
                <artifactId>jib-maven-plugin</artifactId>
                <version>3.4.5</version>
                <configuration>
                    <from>
                        <image>eclipse-temurin:25-jre</image>
                    </from>
                    <container>
                        <mainClass>com.example.orders.OrdersApplication</mainClass>
                    </container>
                </configuration>
            </plugin>
        </plugins>
    </build>
</project>
```

Run Maven with JDK 25. The local comparison also needs a running Docker daemon, the background service that manages images, containers, and volumes. Jib’s direct registry goal does not need that daemon; `jib:dockerBuild` does.

```bash
mvn compile jib:dockerBuild -Dimage=orders:jib
mvn spring-boot:build-image -Dspring-boot.build-image.imageName=orders:buildpacks

docker run --rm -d --name orders-jib -p 127.0.0.1:8081:8080 orders:jib
docker run --rm -d --name orders-buildpacks -p 127.0.0.1:8082:8080 orders:buildpacks
```

Once both applications have started, make the same request to each:

```bash
curl --fail --silent --show-error http://127.0.0.1:8081/orders/status
curl --fail --silent --show-error http://127.0.0.1:8082/orders/status
docker stop orders-jib orders-buildpacks
```

Both responses should be `orders ready`. The `-p` options map two different host ports to port `8080` in each container. That makes the comparison independent of whether either image declares an exposed port in its metadata. Publishing a port is a container-run operation, not an effect of building an image.

```mermaid
flowchart LR
    C["Maven compile"] --> J["jib:dockerBuild"]
    J --> D["Local Docker images"]
    P["Boot repackaging"] --> B["spring-boot:build-image"]
    B --> D
    D --> R["Two running containers"]
    R --> H["Same HTTP response"]
```
1. **Maven compile** produces class files that **jib:dockerBuild** reads. That goal assembles the image and loads it into **Local Docker images**.
2. **Boot repackaging** produces the executable archive. Running **spring-boot:build-image** from the command line drives packaging before using the archive to build and export to **Local Docker images**.
3. **Local Docker images** contains the two differently tagged results. `docker run` starts **Two running containers** from those tags.
4. **Two running containers** serve the **Same HTTP response** because both launch the same application, even though their filesystem layout and launch configuration differ.

`BP_JVM_VERSION` is a build-time input to the Paketo Java buildpacks, not a Spring Boot application property. Setting it says which Java major version the buildpack should select. It cannot make a builder provide Java 25 if that builder’s Java buildpack does not offer it. Likewise, compiling with Java 25 does not provision a Java 25 runtime in a Jib image; the selected base image does that.

**Key points**
- `jib:dockerBuild` loads an image into local Docker; `jib:build` pushes directly to a registry.
- `spring-boot:build-image` packages the application and runs the build with a Docker daemon.
- The build JVM and the image’s runtime JVM are separate choices.

## Under the Hood

### Jib: From the Maven Goal to Registry Objects

For a direct push, use `jib:build`. In this example, `registry.example.com` is a placeholder for a registry where CI has authenticated push access.

```bash
mvn compile jib:build -Dimage=registry.example.com/shop/orders:1.0.0
```

```mermaid
sequenceDiagram
    participant M as Maven
    participant J as Jib
    participant G as Registry
    M->>M: Resolve and compile
    M->>J: Run jib build goal
    J->>G: Read base image metadata
    G-->>J: Return base descriptors
    J->>J: Assemble layers and config
    J->>G: Make required blobs available
    J->>G: Publish manifest for tag
```
1. **Maven** resolves the project dependencies and invokes compilation. This happens in the build process, not in the target container. The compiled output is ready before the image goal runs.
2. **Maven** invokes **Jib** with the project model and plugin configuration. In exploded mode, Jib uses the compiled output and the resolved application dependencies as separate inputs.
3. **Jib** reads base image metadata from **Registry** if needed. **Registry** returns descriptors that identify the base configuration and layers by digest. The diagram uses one name for the registry role; the source and destination can be different servers.
4. **Jib** assembles the application layers and image configuration. Its standard layout separates regular dependencies, snapshot dependencies, resources, and classes. The configuration sets a Java entrypoint using the application classpath and main class.
5. **Jib** makes the required blobs available to **Registry** at the destination. A *blob* is a stored object such as a compressed layer or the image configuration. An existing layer need not be uploaded again if the destination already makes it available for that image.
6. **Jib** publishes the manifest for the tag to **Registry**. The manifest points to the configuration and an ordered list of layers. A client pulling the tag can now resolve that manifest and fetch the objects it needs.

Separate layers make changes cheap only when their bytes stay the same. Changing a method body normally changes the classes layer and the descriptors that point to it, not the dependency layer. Changing a library version normally changes its dependency layer. Jib can reuse layer data in its build cache, while the registry can independently reuse blobs by digest. A build can lose its local cache and still avoid uploading blobs the registry already has.

With `jib:dockerBuild`, the image assembly is similar, but the destination is the local Docker image store. The direct push path does not launch a build container or invoke the Docker daemon. It is Maven and Jib doing build work on the build host, with registry requests over the network. Neither goal starts the `orders` JVM to discover where its files belong.

### Buildpacks: From an Archive to a Launch Process

For the Boot route, the Maven plugin acts as the *platform*: the caller that supplies the application, builder, run image, configuration, and cache storage to the lifecycle. The Boot plugin knows how to package the application and communicate with Docker. The buildpacks know how to inspect the application and provide its runtime.

```mermaid
sequenceDiagram
    participant M as Maven
    participant B as Boot plugin
    participant D as Docker
    participant L as Lifecycle
    participant P as Buildpacks
    M->>M: Run forked package phase, including Boot repackage
    M->>B: Execute build-image with the packaged archive
    B->>D: Prepare images and caches
    B->>D: Stage extracted archive contents in the workspace
    B->>D: Start builder workload
    D->>L: Run lifecycle
    L->>L: Analyze previous image
    L->>P: Detect buildpack group
    P-->>L: Return requirements
    L->>L: Restore eligible layers
    L->>P: Build selected group
    P-->>L: Return layers and processes
    L->>D: Export application image
    D-->>B: Make local image available
```
1. **Boot plugin** packages the application through Maven. The input to the image build is the executable archive, not the project’s live Java process.
2. **Boot plugin** uses **Docker** to prepare the builder and run images and the storage used during the build. The plugin supplies the application and the build-time environment, including `BP_JVM_VERSION`.
3. **Boot plugin** asks **Docker** to start the builder workload. **Docker** runs **Lifecycle** in the builder environment. Work now happens in container processes rather than only inside Maven’s JVM.
4. **Lifecycle** analyzes the previous application image when one is available and records information needed for reuse. A changed image name can remove that previous image from consideration.
5. **Lifecycle** asks **Buildpacks** to detect an applicable group. The builder supplies the ordered candidate groups. The detection results and requirements determine which group can satisfy the application.
6. **Buildpacks** return requirements to **Lifecycle**. This is the point where identifying a Java application and specifying needed capabilities matter; selecting an applicable group does not mean its dependencies have already been installed.
7. **Lifecycle** restores eligible cached layers so selected buildpacks can reuse prior work. Restoration does not force reuse: a buildpack can still decide that a cached contribution no longer matches its inputs.
8. **Lifecycle** runs the selected **Buildpacks** in order. They contribute layer directories, metadata, and launch process definitions. A layer may be useful only during the build, at launch, or eligible for caching; those are separate properties.
9. **Lifecycle** exports the application image through **Docker** in this local build. The image combines the run image with application and launch layers plus launch configuration. Build-only tools are not automatically copied into it.
10. **Docker** makes the tagged image available to **Boot plugin** and later to `docker run`. Publishing with `publish=true` does not change the export: the lifecycle still exports to the Docker daemon, and the Boot plugin then pushes that tagged image to the registry. The builder workload and the daemon are still required.

With a typical Paketo Java builder, one contribution supplies the JVM and another handles the Spring Boot archive. A Boot layered archive includes `BOOT-INF/layers.idx`, a description of which archive entries belong to which layer groups. A buildpack that understands this index can use it to separate application and dependency content. This is a different input from Jib’s Maven dependency model. It is also why “Buildpacks always put my whole JAR in one layer” is not a useful rule.

On container startup, Docker starts the entrypoint in the image configuration. Jib normally starts Java directly. A Buildpacks image uses a lifecycle launcher: it selects the configured launch process and applies the launch environment so the process can find its runtime and files. Detection, restoration, and export are already finished; they do not run again when the container starts. If either image fails to start, a successful build only tells you that an image was assembled, not that the launch process is healthy.

### See It Yourself

Rebuild each local tag after changing only the returned string in `status()`. Run the following inspection commands before and after the edit and compare the results:

```bash
docker image inspect orders:jib \
  --format '{{json .Config.Entrypoint}} {{json .RootFS.Layers}}'
docker image inspect orders:buildpacks \
  --format '{{json .Config.Entrypoint}} {{json .RootFS.Layers}}'
```

The entrypoints show who starts the application. `RootFS.Layers` lists the ordered filesystem layer IDs for the uncompressed layer contents; they are not necessarily the compressed blob digests in a registry manifest. Compare each image with its own previous build, not with the other tool’s layout. Keep the base or builder inputs fixed if you want the edit to be the only variable.

Watch the Boot build console for the analyze, detect, restore, build, and export phases and the buildpack names that report activity. If a layer changed unexpectedly, start with the inputs to the phase that produced it. An updated run image, a different Java dependency, and an edited application class can all change the final image digest, but they leave different evidence in the build.

**Key points**
- Jib builds layer data from Maven outputs and publishes a manifest that references it.
- The Buildpacks lifecycle coordinates detection, restoration, build, and export inside the builder environment.
- A cache hit, a registry blob already present, and an unchanged final image are different outcomes.

## Operate the Build in CI

A fast build on your laptop is not proof of a fast build in CI. An ephemeral runner is a build machine discarded after one job. It starts without yesterday’s local state unless your pipeline restores that state. Maven’s dependency cache, Jib’s layer cache, the Docker image store, and Buildpacks cache volumes solve different problems. Restoring one does not restore the others.

```mermaid
flowchart LR
    A["CI build starts"] --> C{"Build state available?"}
    C -->|Yes| R["Check reusable layers"]
    C -->|No| F["Rebuild required layers"]
    R -->|Reuse is valid| E["Assemble and export"]
    R -->|Inputs changed| F
    F --> E
    E --> V["Verify published digest"]
```
1. **CI build starts** by resolving its source, dependencies, and image-building inputs.
2. **Build state available?** asks whether a prior cache or previous image is visible to this build. The **Yes** path goes to **Check reusable layers**; the **No** path goes to **Rebuild required layers**.
3. **Check reusable layers** tests whether prior work matches current inputs. **Reuse is valid** goes to **Assemble and export** with that work; **Inputs changed** goes to **Rebuild required layers** for the contributions that no longer match.
4. **Rebuild required layers** produces the missing work and then goes to **Assemble and export**. Even here, the destination registry may already have some resulting blobs.
5. **Assemble and export** makes an image available. **Verify published digest** identifies the exact registry artifact to test and promote, regardless of how much work was reused.

For Buildpacks, avoid defeating reuse by changing the image name on a persistent builder without thinking about its caches. The Boot plugin’s default build and launch cache volume names are derived from the target image name. If every commit gets a different name, the default volume names can change with it.

```bash
# Wrong for default cache reuse on the same Docker daemon: a new image name per commit.
mvn spring-boot:build-image \
  -Dspring-boot.build-image.imageName="orders:$(git rev-parse --short HEAD)"

# Better on a dedicated builder: keep the build name stable and tag the result.
mvn spring-boot:build-image \
  -Dspring-boot.build-image.imageName=orders:ci-build
docker tag orders:ci-build "orders:$(git rev-parse --short HEAD)"
```

A stable name is not a lock. Two concurrent jobs sharing one Docker daemon can race: one job can replace `orders:ci-build` before the other tags it. Use this example on isolated runners or serialize the jobs that share the tag. If you need distinct output names on a persistent builder, configure cache volumes explicitly and manage their isolation. On an ephemeral runner, a stable name alone cannot recover a volume from a destroyed daemon.

Set a policy for inputs as well as outputs. A tag is a mutable name unless the registry enforces immutability. For a Jib release, record or pin the Java base digest. For a Buildpacks release, control the builder and run image; a builder digest does not by itself pin a mutable run-image reference. Review and update pins on purpose. Rebuilding an old commit against a floating base and retagging the result is not the same as promoting the image you already tested.

Separate cache policy from concurrency and network policy. Jib jobs can hit dependency and registry endpoints in parallel; Buildpacks jobs can also contend for Docker storage, disk bandwidth, and runtime downloads. A cold burst can fail due to registry throttling or disk exhaustion even when compilation succeeds. Measure build time separately from pull and push time, and identify which endpoint is failing before raising job concurrency or retrying the whole build.

Finally, confirm that the image contains a JVM able to load the application and is built for the deployment platform. A Java 25 class running on an older JVM can fail with `UnsupportedClassVersionError`. An image built for the wrong CPU architecture can fail before Java starts. Inspecting the local architecture is a useful first check for a single-platform build:

```bash
docker image inspect orders:jib orders:buildpacks \
  --format '{{.Os}}/{{.Architecture}}'
```

Also check the configured user against deployment policy rather than assuming the tools set the same defaults. A Java base may default to root; Jib can set a container user explicitly. Buildpacks launch settings depend on the builder and run image. A production smoke test should start the published image with the intended runtime constraints and call `/orders/status`. That catches launch failures that exit codes from Maven cannot.

**Key points**
- Maven artifacts, image layers, and Buildpacks cache volumes have separate lifetimes.
- A stable Buildpacks build name helps on persistent builders but needs isolation from concurrent jobs.
- Test the exact published image under deployment constraints before promoting its digest.

## What Jib and Cloud Native Buildpacks Are NOT

```mermaid
flowchart LR
    A["Image build complete"] --> B["Inspect launch defaults"]
    A --> C["Verify exact image"]
    A --> D["Define runtime policy"]
```
1. **Image build complete** means the tool produced an image. It does not establish that the following three responsibilities are handled.
2. **Inspect launch defaults** checks the entrypoint, arguments, user, and other image configuration that the chosen build path produced.
3. **Verify exact image** means testing the artifact identified by its digest rather than relying on a tag that may move.
4. **Define runtime policy** means configuring the deployment separately, including what it injects at startup and where it allows the process to listen.

### Not a Dockerfile Interpreter

Neither tool reads a Dockerfile and converts its instructions to another syntax. If your Dockerfile installs a font package with a command, switching to Jib does not carry that step over. Use a base image that already includes the fonts, copy files when copying is sufficient, or keep the Dockerfile. With Buildpacks, check whether the approved builder already supports the requirement before adding custom build logic.

### Not a Guarantee of Repeatable Releases

Layer reuse is about avoiding repeated work. Release repeatability is about controlling inputs and identifying outputs. The following commands contrast a movable deployment reference with an exact one. Set `ORDERS_IMAGE_DIGEST` to the `sha256:...` digest recorded from the successful registry publication before running the second command.

```bash
# Wrong for verifying an exact release: the tag can point to a different image.
docker pull registry.example.com/shop/orders:latest

# Right: resolve the exact manifest recorded by the release job.
docker pull "registry.example.com/shop/orders@${ORDERS_IMAGE_DIGEST}"
```

Digest promotion does not require reproducing identical bytes in every rebuild. It means promoting the bytes you already built and tested. You can still rebuild when you need to apply patches, then test and promote the new digest.

### Not a Runtime Configuration System

`BP_JVM_VERSION` selects a build dependency; it does not choose which port a running Spring application listens on. Set runtime values when you run the container or define its deployment. For example, to give this service port `8090` inside its container:

```bash
docker run --rm -e SERVER_PORT=8090 \
  -p 127.0.0.1:8083:8090 orders:buildpacks
```

The application listens on `8090`, and Docker maps host port `8083` to it. The same runtime setting works for `orders:jib`. Supply environment-specific credentials at runtime through the deployment’s secret mechanism; do not bake them into the image to make the build self-contained.

**Key points**
- Build an image with the tool that can express its actual requirements.
- Use digests to identify release artifacts and caches to speed up builds.
- Inject environment-specific configuration and secrets at deployment time.

## Putting It All Together

For `orders`, start with one explicit ownership decision. If the service team owns the Java base and wants to publish from a Maven runner with no Docker daemon, choose Jib. If the platform team supplies a builder with a supported Java 25 runtime and owns the buildpack updates, choose Buildpacks. In either case, operate one release path rather than maintaining both just because both can build the service.

```mermaid
flowchart LR
    A{"Who owns runtime assembly?"}
    A -->|Service team| J["Jib and pinned Java base"]
    A -->|Platform team| B["Buildpacks and approved builder"]
    J --> T["Test published image"]
    B --> T
    T --> P["Promote tested digest"]
```
1. **Who owns runtime assembly?** asks who maintains the inputs and diagnoses image failures. The **Service team** branch selects **Jib and pinned Java base** when the application team already owns the runtime choice.
2. The **Platform team** branch selects **Buildpacks and approved builder** when a shared builder is the maintained way to supply that runtime. The run image belongs in the approval decision too.
3. Both **Jib and pinned Java base** and **Buildpacks and approved builder** lead to **Test published image**. Pull the published result, start it with the intended settings, and make the same HTTP request you used locally.
4. **Test published image** leads to **Promote tested digest** only on success. Promotion records or deploys the same artifact; it does not rebuild it from the same Git commit.

The release job below shows the choice at the command line. Run only one of the build commands. For the Buildpacks option, the Docker daemon must be available, the chosen builder must support Java 25, and Boot’s Docker publish registry credentials must be configured for the destination. For Jib, configure credentials that its registry client can use. In both cases, use protected CI credentials rather than committing them to `pom.xml`.

```bash
image="registry.example.com/shop/orders:$(git rev-parse HEAD)"

# Jib path: assemble and publish without a Docker daemon.
mvn verify jib:build -Dimage="$image"

# Buildpacks alternative: run the builder, export to the Docker daemon, then push to the registry.
mvn verify spring-boot:build-image \
  -Dspring-boot.build-image.imageName="$image" \
  -Dspring-boot.build-image.publish=true
```

Treat the commit tag as a way to find the build, not as proof of what ran. Record the published digest, then use a Docker-enabled test environment to pull that digest and exercise `/orders/status`. If the request fails, inspect the launch configuration and application logs. If the build fails earlier, use the build output to distinguish Maven compilation, Jib registry access, and Buildpacks detection or export. Those are different failures with different owners.

**Key points**
- Choose the build path based on ownership and CI requirements, not on which command is shorter.
- Test the exact artifact that your deployment will pull.
- Update the base or builder deliberately, then rebuild, verify, and promote a new digest.
