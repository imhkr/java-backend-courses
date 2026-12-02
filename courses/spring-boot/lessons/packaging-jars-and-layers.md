# Packaging: Jars and Layers

The Dispatch team ships a Java service that answers one question: is the dispatch desk accepting work? A developer changes the answer from `open` to `closed`. The change is one line, but the next release makes the build system package and publish the service’s libraries again.

The team already has a JAR, an archive that contains Java class files and other resources. Running `java -jar` works on a laptop. The release problem starts when the team copies that whole archive into a container image, the filesystem and launch configuration shipped to a container runtime. The build treats the JAR as one file, even though most of its contents rarely change.

The team wants to keep that one-file release without making every image build pay for every library. Spring Boot can record which files belong together, then extract those groups. The image build can copy each group separately so that a change to the dispatch code does not invalidate the copy of the unchanged libraries.

After the change, developers still run the same JAR locally. The image build uses that JAR as its input, but the running image reads the application and its libraries from separate files. The application code does not have to know which layout it runs from.

**Spring Boot layered packaging keeps a JAR runnable as one file while recording groups of entries that a build can extract and turn into separately reusable image layers.**

## One Release, Two Layouts

A plain JAR produced by the Maven JAR plugin contains your compiled classes and resources. It does not normally contain your dependency JARs. A Java classpath is the set of locations a class loader searches for classes and resources. You can run a plain application JAR if you supply a main class and arrange that classpath yourself; the archive alone does not solve either problem.

An executable Spring Boot JAR adds a launcher and includes the dependencies as **nested JARs**, meaning intact JAR files stored as entries inside the outer archive. The Boot launcher makes the nested layout usable by Java. This is not the same as flattening the classes of every library into one archive: each library keeps its own archive and resources.

Layer metadata answers a separate question: which entries should be copied together when building an image? An image layer represents filesystem changes. Keeping those changes separate lets builders and registries reuse an unchanged layer instead of handling the application and all of its libraries as one blob. Putting a layer index inside the JAR does not create any image layers by itself.

```mermaid
flowchart TD
    P["Plain JAR and runtime dependencies"] --> R["Boot repackaging"]
    R --> E["Executable JAR with layer index"]
    E --> J["Direct Java launch"]
    E --> X["Layer extraction"]
    X --> I["Separate image copies"]
```
1. **Plain JAR and runtime dependencies** go to **Boot repackaging**. Maven has already built the application archive and resolved the libraries the application needs.
2. **Boot repackaging** produces an **Executable JAR with layer index**. It adds the launcher, packages application classes and libraries into separate locations, and records which entries belong to each layer.
3. The **Executable JAR with layer index** supports a **Direct Java launch**. The launcher finds the application classes and nested JARs without consulting the layer index.
4. The same **Executable JAR with layer index** supports **Layer extraction**. Here the index tells extraction tools which files to put in each group.
5. **Layer extraction** supplies **Separate image copies**. The Dockerfile, not the archive, determines whether those groups become separate image layers.

A plain JAR is still the right output for a library. Consumers expect your classes at the archive root, where a normal classpath lookup can find them. Repackaging an application into an executable Boot JAR moves its application classes under `BOOT-INF/classes/`; that layout is intended for launching, not for consumption as a regular Maven dependency. If another service needs your types, publish those types in a library module rather than depending on the deployable application JAR.

The one-file layout is useful even if you never build an image. It gives you a single artifact to publish, verify and run. Conversely, if an existing deployment system already assembles a classpath from individual files, an executable archive may duplicate work that system does for you. Choose the format for how you deploy, not for how many features the packaging plugin offers.

**Key points**
- A plain JAR contains application code; an executable Boot JAR also contains a launcher and nested libraries.
- An executable JAR can run without an image, and a layered JAR does not create an image.
- Publish a plain library JAR when another application needs to consume your classes.

## Build and Inspect the Jar

Use Maven 3.9 or later with JDK 25. The example is a single-module project. The Spring Boot Maven plugin **repackages** the JAR: it takes Maven’s ordinary archive and rewrites it into Boot’s executable layout. With `spring-boot-starter-parent`, declaring the plugin activates the inherited `repackage` execution. Binding that execution correctly matters more than whether the IDE can launch your application: an IDE can assemble a classpath even when the packaged release artifact is wrong.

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
    <artifactId>dispatch</artifactId>
    <version>1.0.0</version>
    <properties>
        <java.version>25</java.version>
        <project.build.outputTimestamp>2026-12-01T00:00:00Z</project.build.outputTimestamp>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
    </dependencies>
    <build>
        <finalName>dispatch</finalName>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
                <configuration>
                    <mainClass>com.example.dispatch.DispatchApplication</mainClass>
                    <layers>
                        <enabled>true</enabled>
                    </layers>
                </configuration>
            </plugin>
        </plugins>
    </build>
</project>
```

The `mainClass` setting selects the Java entry point explicitly. It prevents a build from depending on which main method the plugin discovers if someone later adds another runnable class. The `layers.enabled` setting makes the packaging choice visible; layer metadata is enabled by default. `project.build.outputTimestamp` supplies a stable timestamp to archive-producing plugins that support it. That helps identical inputs produce identical archive bytes. It does not freeze dependencies or make arbitrary generated resources deterministic.

Put the following class in `src/main/java/com/example/dispatch/DispatchApplication.java`. The endpoint exists so you can verify that two different packaging layouts actually start the same application.

```java
package com.example.dispatch;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class DispatchApplication {

    public static void main(String[] args) {
        SpringApplication.run(DispatchApplication.class, args);
    }
}

@RestController
class DispatchStatusController {

    @GetMapping("/dispatch/status")
    String status() {
        return "open";
    }
}
```

```mermaid
flowchart TD
    S["Dispatch source"] --> C["Maven compiler"]
    C --> J["Maven JAR plugin"]
    J --> B["Boot repackage goal"]
    B --> A["target/dispatch.jar"]
    A --> V["Archive inspection"]
```
1. **Dispatch source** goes to the **Maven compiler**, which produces class files targeting Java 25.
2. The **Maven JAR plugin** takes the compiled classes and project resources and writes the plain application archive.
3. The **Boot repackage goal** takes that plain archive and the resolved dependencies. It adds the launcher, nested libraries, manifest attributes and indexes.
4. The **Boot repackage goal** writes the runnable result as **target/dispatch.jar**, replacing the main artifact in this configuration.
5. **Archive inspection** reads **target/dispatch.jar** to verify the artifact you will ship, rather than relying on the IDE or the success of compilation.

Use the shell commands below to build, inspect and run the release artifact. The `jar` utility comes with the JDK. The **manifest** is the archive’s metadata file; its `Main-Class` attribute tells the Java launcher what to invoke. Here `Main-Class` identifies the Boot launcher, while `Start-Class` identifies `DispatchApplication`. `BOOT-INF/classpath.idx` lists dependency archives in classpath order. `BOOT-INF/layers.idx` assigns entries and paths to layer groups in extraction order.

```bash
mvn clean package

jar --list --file target/dispatch.jar \
  | grep -E 'JarLauncher.class|^BOOT-INF/(classes/|lib/|classpath.idx$|layers.idx$)'

unzip -p target/dispatch.jar META-INF/MANIFEST.MF
unzip -p target/dispatch.jar BOOT-INF/layers.idx

java -jar target/dispatch.jar
```

From a second terminal, run `curl -fsS http://localhost:8080/dispatch/status` after startup. The response body is `open`. Stop the process before using the same port for another run. If a build keeps a `.original` archive alongside the executable one, do not ship it by selecting files with a wildcard. Copy the exact artifact you inspected.

The four default layer groups are `dependencies`, `spring-boot-loader`, `snapshot-dependencies`, and `application`, in that order. `dependencies` holds ordinary non-snapshot external libraries. `spring-boot-loader` holds the launcher implementation. `snapshot-dependencies` holds external dependencies whose versions contain `SNAPSHOT`, which can change without a new version string. `application` holds your classes and resources, plus local module dependencies that the plugin identifies as part of the current build. The groups reflect expected rates of change, not the order in which Java loads the corresponding classes.

**Key points**
- Test `target/dispatch.jar`, not just the IDE’s assembled classpath.
- `Main-Class` starts Boot’s launcher; `Start-Class` names your application.
- The classpath index controls library order; the layer index controls grouping for extraction.

## Under the Hood

There are two startup paths worth separating. In the first, you invoke `java -jar target/dispatch.jar` directly. In the second, you run Boot’s tools mode at image build time to produce another layout, then start the extracted application at deploy time. These paths differ in how they establish the classpath. They converge when `DispatchApplication.main` calls `SpringApplication.run`.

### Direct Launch From the Archive

```mermaid
sequenceDiagram
    participant Java as Java
    participant Boot as JarLauncher
    participant Loader as LaunchedClassLoader
    participant Archive as NestedJarFile
    participant App as DispatchApplication
    Java->>Boot: Invoke manifest main
    Boot->>Loader: Set up classpath URLs
    Boot->>Loader: Load the start class
    Loader->>Archive: Read packaged entries
    Boot->>App: Invoke application main
    App->>App: Call SpringApplication.run
    App->>Loader: Resolve required classes
    Loader->>Archive: Read library entries
```
1. **Java** invokes **JarLauncher**, the class named by `Main-Class`. That class is visible at the outer archive root, so Java does not yet need to know anything about `BOOT-INF`.
2. **JarLauncher** sets up the classpath URLs for **LaunchedClassLoader**. These URLs refer to locations to search, not a preloaded map of every class. They cover `BOOT-INF/classes/` and the library JARs under `BOOT-INF/lib/`.
3. **JarLauncher** asks **LaunchedClassLoader** to load the start class named by the manifest.
4. **LaunchedClassLoader** uses Boot archive support, represented by **NestedJarFile**, to read packaged entries. In this launch the application class is an entry under `BOOT-INF/classes/`; library classes live inside the nested archives.
5. **JarLauncher** invokes the main method of **DispatchApplication** once it has found the class. The launcher installs its class loader as the current thread’s context class loader so code that looks up classes or resources through that thread can see the packaged classpath.
6. **DispatchApplication** calls `SpringApplication.run`. This passes control from packaging and launch into normal Boot startup, still on the main thread.
7. As startup proceeds, **DispatchApplication** and the code it calls trigger further class resolution through **LaunchedClassLoader**. The arrow shows demand for classes, not that application code calls the loader directly for every class.
8. When a required class or resource is in a dependency, **LaunchedClassLoader** uses **NestedJarFile** support to read the library entry. These reads are not limited to startup; later application activity can trigger more of them.

The implementation types in this path include `org.springframework.boot.loader.launch.JarLauncher`, `org.springframework.boot.loader.launch.LaunchedClassLoader`, and `org.springframework.boot.loader.jar.NestedJarFile`. `JarLauncher` selects the executable JAR layout and uses the common `Launcher` implementation to create the loader and invoke the application. Classpath entries are selected at launch. Individual class files are read as they are needed. The launcher normally reads dependencies in place. If a library is marked `requiresUnpack`, the launcher extracts that library to a temporary file during launch.

That distinction comes from how ZIP archives work. A JAR is a ZIP archive with Java conventions. Its **central directory** lists entries and where their data is stored. Boot writes dependency JAR entries into the outer archive using the ZIP `STORED` method, so the outer archive does not compress their bytes a second time. Boot can seek to a nested JAR’s byte range and read entries within it without first inflating the entire nested JAR to disk. Classes inside that library can still be compressed by the library’s own archive. Rewriting an executable JAR with a ZIP tool that compresses the nested JAR entries can break this access path.

The layer index is not part of class lookup. Moving a library from `dependencies` to another layer group does not give it precedence over a conflicting class. The relevant data for loading is the ordered classpath locations and the archive entry metadata. This separation allows you to change how files are grouped for delivery without using that grouping to change what Java loads.

### Extraction and Launch From Files

With the example’s default tooling support, `-Djarmode=tools` selects a Boot tools operation instead of invoking `Start-Class`. Put the JVM option before `-jar`; options after the JAR name are arguments to the program. The `list-layers` command reads the layer index and prints its group names. `extract --layers` writes the launch layout into separate directories at build time. Neither command creates an application context or starts the endpoint.

```bash
java -Djarmode=tools -jar target/dispatch.jar list-layers
java -Djarmode=tools -jar target/dispatch.jar extract \
  --layers --destination target/extracted

ls target/extracted
unzip -p target/extracted/application/dispatch.jar META-INF/MANIFEST.MF
```

The layer directories are build outputs, not four different runtime classpaths. In the image, you copy their contents into one working directory. The resulting **extracted layout** has a runnable `dispatch.jar` and a `lib/` directory alongside it. The extracted JAR’s manifest identifies the application’s main class and uses `Class-Path` entries that refer to the external library JARs. At runtime, Java resolves those relative paths from the location of `dispatch.jar`. The libraries are regular files, so this run does not need Boot’s nested-JAR lookup path.

Treat the extracted directory as a unit. Copying just its smaller `dispatch.jar` to a different directory can leave Java able to find `DispatchApplication` but unable to resolve `SpringApplication` or another dependency. Extracting layers is thus a build-time transformation. Running the result is a normal Java launch that depends on the resulting files being together.

### See It Yourself

Compare the manifests of `target/dispatch.jar` and `target/extracted/application/dispatch.jar`. The former shows the launcher and start class; the latter shows the application main class and external classpath. Then trace where the JVM loads each class in the original layout:

```bash
java -Xlog:class+load=info:file=target/direct-class-load.log \
  -jar target/dispatch.jar

grep -E 'JarLauncher|LaunchedClassLoader|DispatchApplication|SpringApplication' \
  target/direct-class-load.log
```

Run the `grep` from a second terminal or after stopping the application. After you build the image in the next section, the same JVM option can be used in the extracted layout. Compare the source locations for classes such as `SpringApplication`: look for a library inside the outer archive in the first run and a library file beside the extracted JAR in the second. This tells you which layout the JVM is using, not which image layers your builder reused.

**Key points**
- The direct launcher builds a classpath and loads classes on demand without extracting the whole archive; dependencies marked `requiresUnpack` are extracted to temporary files.
- `BOOT-INF/layers.idx` affects extraction, not class precedence.
- Layer extraction does not start Spring, and the extracted runtime needs its external `lib/` files.

## Keep Image Layers Reusable

A Dockerfile uses `FROM` to start a build stage from a base image and `COPY` to put files into that stage’s filesystem. A **build stage** is a named or unnamed intermediate filesystem and configuration used to assemble the image. Here the first stage extracts the release JAR. The final stage receives only the files needed to run it. The goal is to keep changes to application files from invalidating earlier, unchanged file copies.

This Dockerfile keeps the one-file launch simple but gives the image build no useful boundary within the JAR. It is the wrong choice if your goal is to reuse the library layer across frequent application-only releases.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/dispatch.jar dispatch.jar
# Any change inside the archive changes the input to this copy.
ENTRYPOINT ["java", "-jar", "dispatch.jar"]
```

A layer-aware Dockerfile extracts the JAR, then copies the groups from least likely to change to most likely to change. Save this version as `Dockerfile` for the commands that follow.

```dockerfile
FROM eclipse-temurin:25-jre AS extract
WORKDIR /build
COPY target/dispatch.jar dispatch.jar
RUN java -Djarmode=tools -jar dispatch.jar extract --layers --destination extracted

FROM eclipse-temurin:25-jre
WORKDIR /app
# Keep dependency bytes separate from files that change with application code.
COPY --from=extract /build/extracted/dependencies/ ./
COPY --from=extract /build/extracted/spring-boot-loader/ ./
COPY --from=extract /build/extracted/snapshot-dependencies/ ./
COPY --from=extract /build/extracted/application/ ./
ENTRYPOINT ["java", "-jar", "dispatch.jar"]
```

```mermaid
flowchart TD
    A["Release JAR"] --> X["Extract stage"]
    X --> D["Dependencies copy"]
    D --> L["Loader copy"]
    L --> S["Snapshot copy"]
    S --> C["Application copy"]
    C --> R["Runtime image"]
```
1. The **Release JAR** goes into the **Extract stage** because the archive is the input you already built and tested.
2. The **Extract stage** supplies files for the **Dependencies copy**. Stable external libraries go first because they tend to be the most reusable files across application edits.
3. The **Loader copy** follows the **Dependencies copy** and adds any files supplied for the Boot loader group. Retaining this group in the Dockerfile preserves the default layer order.
4. The **Snapshot copy** follows the **Loader copy**. A mutable dependency version should not make the preceding stable dependency copy change.
5. The **Application copy** follows the **Snapshot copy**. Your application files and launch JAR arrive last so an application edit does not need to disturb earlier copies.
6. The **Runtime image** contains the merged files from all four copies. It runs `java -jar dispatch.jar` from `/app` and does not carry the original upload JAR from the **Extract stage**.

The arrows between copy steps represent their order in the final stage. Each copy takes files from the extract stage, not from the output directory of the previous copy. Copying the whole extraction directory in one instruction would keep the group directories, not merge their contents into the runtime layout. Collapsing all the files into one directory before a single `COPY` would launch correctly if the layout were preserved, but would discard the image-layer separation you wanted.

```bash
docker build --progress=plain -t dispatch:1.0.0 .
docker image history dispatch:1.0.0
docker run --rm -p 127.0.0.1:8080:8080 dispatch:1.0.0
```

After startup, check `curl -fsS http://localhost:8080/dispatch/status` again. Stop the container, change `open` to `closed`, and build with `mvn clean package` and `docker build --progress=plain -t dispatch:1.0.1 .`. Start the new image on the same port. The response body should now be `closed`. Compare the build logs for the four final-stage copy steps, not just the extraction command.

Expect the extraction stage to run again: its input is the entire release JAR, and those bytes changed. Reuse is still possible in the final stage because each `COPY --from=extract` selects a subset of the extracted files. For cache hits, the builder needs access to an earlier build’s cache and the relevant copy inputs and preceding steps must match. A fresh CI worker may report no cache hits even when the resulting image can reuse unchanged blobs already present in a registry. A **registry** stores images and the content-addressed blobs they reference; content-addressed means identified by a digest of the stored bytes. Build cache reuse and registry blob reuse are two distinct results.

Keep the comparison controlled. Do not update your JDK image, packaging plugin and application code in the same experiment. The example uses a readable base image tag; for a repeatable release use an approved base image digest and update it deliberately. Also avoid timestamps in generated resources unless they are required. Build timestamps and mutable dependencies can cause two builds from the same source to differ, which makes a cache miss harder to explain.

**Key points**
- Copy extracted groups separately and put the application copy last.
- Extraction can rerun even when final-stage dependency copies are reusable.
- A builder cache hit and a registry already having a blob are different outcomes.
- Keep the extracted application JAR and its `lib/` directory together.

## What Layered Packaging Is NOT

```mermaid
flowchart TD
    C["Package layout change"] --> M["Module boundary unchanged"]
    C --> P["Steady-state request cost not fixed"]
    C --> S["Release safety still required"]
```
1. A **Package layout change** leaves the **Module boundary unchanged**. Moving files between delivery groups does not restrict which classes can depend on one another.
2. A **Package layout change** leaves **Steady-state request cost not fixed**. A different way of delivering the same bytecode does not remove the database calls, allocation or contention in the request path.
3. A **Package layout change** leaves **Release safety still required**. The same libraries still ship, and the same controls are needed to identify, verify and replace the release.

### A Module Boundary

A module boundary is a rule about which code may use which other code. An image layer is a set of shipped filesystem changes. Putting a shared library in a separate image layer does not enforce Java visibility or stop the Dispatch controller from importing an internal class. Put architectural boundaries in your project and Java APIs, not in `layers.idx`.

A multi-module build also does not imply one image layer per Maven module. If a local module changes alongside the application most of the time, keeping it in the application group is sensible. A custom layer for that module earns its place only if it has a meaningfully different release cadence and there is enough data to reuse. Otherwise you add packaging rules and extraction checks for little benefit.

### A Request-Throughput Optimization

Throughput is the number of requests the service can complete in a unit of time. Separating libraries into image layers can reduce transfers when new instances are deployed to hosts that already have those layers. It does not give an already-running instance more CPU, more heap, or faster database queries. The archive layout can affect startup I/O; whether that matters depends on the storage and what is already cached.

During a rollout under load, expect the first start on a cold host to differ from a start on a host that has the base and library layers. A registry with constrained bandwidth can still slow down a rollout if many hosts must fetch a newly changed layer at once. Likewise, extracting dependencies in every container’s entrypoint would repeat I/O and require writable space on each start. Extract in the build, so instance startup spends its time starting Java and the application, not preparing its filesystem.

### A Security Boundary or Patch Mechanism

Separate layers are not separate permissions. Do not copy credentials into an image and then delete them in a later instruction: earlier layers remain part of the image and may still contain the bytes. Separating dependencies also does not remove any dependency from the release. Scan the image you actually promote, so the check covers the base runtime as well as extracted application libraries.

If a library needs a security fix, change the dependency in the build inputs and rebuild and test the complete release. Replacing a JAR by hand in an extracted directory bypasses dependency resolution, can leave the manifest pointing at another version, and creates a runtime you cannot reproduce from source. Layers let you distribute a tested release efficiently; they do not make parts of that release independently safe to swap.

**Key points**
- Layer membership does not enforce Java access or dependency rules.
- Measure transfer, startup and request throughput separately.
- Scan and promote the complete image; patch libraries through a reproducible rebuild.

## Putting It All Together

For Dispatch, build the executable JAR once and make the image from that artifact. An **artifact** is a build output you can store and promote. An artifact or image **digest** identifies bytes rather than a mutable tag or filename. Promote the tested image digest, and keep the JAR and build inputs that produced it so you can trace an incident back to a specific release.

```mermaid
flowchart TD
    B["Build release JAR"] --> J["Verify direct launch"]
    J --> I["Build layered image"]
    I --> R["Verify extracted launch"]
    R --> P["Promote image digest"]
    P --> N["Repeat with an application edit"]
    N --> C["Compare reuse and behavior"]
```
1. **Build release JAR** produces one known `target/dispatch.jar` from a known revision.
2. **Verify direct launch** checks that the manifest, launcher and nested libraries work together and that the endpoint returns its expected value.
3. **Build layered image** uses that exact JAR, extracts it once, and copies its groups into the runtime filesystem.
4. **Verify extracted launch** checks that Java can find the external libraries and that the endpoint behaves the same way it does in the direct launch.
5. **Promote image digest** identifies the tested image by its bytes so another environment does not accidentally start a different image under the same tag.
6. **Repeat with an application edit** makes a controlled change without altering the plugin, dependencies or base image.
7. **Compare reuse and behavior** checks two independent outcomes: whether stable files were reused and whether the new application response reached the running service.

When the release breaks, diagnose the layout before digging into application code. If `java -jar` cannot find the manifest entry point, check that you shipped the repackaged artifact. If the direct JAR works but the extracted launch cannot find a class, check the extracted manifest and the files under `lib/`. If both launches work but your delivery metrics show no improvement, check what changed in the earliest image layers and whether the builder, registry or target host had anything to reuse.

Start with the four default groups. Measure build time, uploaded bytes and bytes pulled onto a host separately; each points to a different part of the release pipeline. If you deploy a JAR directly, stop at the executable artifact. If container delivery moves unchanged libraries repeatedly and costs time you can measure, keep the layered image. Add custom groups only when a real release pattern warrants another boundary.

**Key points**
- Build once, verify both launch layouts, and promote the tested image by digest.
- Use manifests and the extracted file layout to diagnose launch failures.
- Keep default layers until release measurements justify a different split.
