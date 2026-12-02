# Layers and the Build Cache

You own a Java service called `orders`. You change one line of Java, run `docker build`, and watch Maven download the same dependencies it downloaded on your last build. The code change takes seconds to test; the image build spends most of its time waiting on a repository.

Your Dockerfile copies the entire project before it runs Maven. That makes the build simple to read, but Docker cannot tell which files Maven uses to resolve dependencies and which files it uses to compile the service. Both operations start from the same changing set of files.

You split the build at the point where those inputs diverge. First you copy the Maven project descriptor and resolve dependencies. Then you copy the Java source and compile it. Now a source edit still requires compilation, but it no longer invalidates the dependency-resolution step.

That improvement raises a second question: what happens when the descriptor changes, or when the build runs on a fresh CI runner? The answer depends on whether Docker can skip an operation entirely, whether Maven can reuse downloads when it does run, and where each kind of state is stored.

**An image layer is an immutable filesystem change, and the build cache is a store of reusable build results that lets Docker skip operations whose relevant inputs still match.**

## Put Stable Inputs First

A build context is the set of files a build can read through instructions such as `COPY`. In `docker build .`, the final dot selects the current directory as the context. A `.dockerignore` file excludes paths from that context. It is your first opportunity to say what does not belong in the build.

A Dockerfile is a recipe, not a list of files to publish. Instructions such as `COPY` and `RUN` can produce filesystem changes. Instructions such as `ENTRYPOINT` set image configuration: they tell Docker what to start without adding application files. Do not count Dockerfile lines to work out how many filesystem layers an image has.

A cache hit means Docker can reuse an operation’s previous result instead of running it again. A cache miss means no suitable result was found. The important question is not “Which line changed?” but “Which operation reads the changed input, and which later operations depend on its result?”

Start with a Maven project whose descriptor is `pom.xml` and whose Java code lives in `src`. This Dockerfile builds the application, but it makes every change under `src` an input to dependency resolution.

```Dockerfile
FROM maven:3.9-eclipse-temurin-25
WORKDIR /workspace
COPY . .
RUN mvn -B dependency:go-offline
RUN mvn -B verify
```

The problem is `COPY . .`, not the existence of two Maven commands. When a source file changes, Docker sees a different input to `COPY`. The first `RUN` now starts from a different filesystem result. Docker does not inspect the Maven command and infer that it could have ignored the edited Java file.

```mermaid
flowchart LR
    P["pom.xml"] --> D["Resolve dependencies"]
    D --> V["Verify and package"]
    S["Java source"] --> V
```
1. `pom.xml` feeds `Resolve dependencies`. In this single-module example, the descriptor declares the dependencies and build plugins Maven should resolve.
2. `Resolve dependencies` feeds `Verify and package`. A change to that earlier result can affect compilation or tests, so the later operation depends on it.
3. `Java source` feeds `Verify and package` directly. A source edit should make this operation run again without making `Resolve dependencies` run again.

Put the exclusions in `.dockerignore`, next to the Dockerfile:

```text
.git
target
.idea
*.iml
.env
.env.*
```

Excluding `target` keeps a host-built JAR from entering the context and obscuring what the container build produced. Excluding `.git` prevents repository data from entering it. Excluding `.env` files reduces accidental exposure, but it is not a reason to keep secrets alongside build inputs.

There is a tradeoff: excluding files can break a build that actually needs them. A Maven plugin that derives a version from Git metadata cannot read an excluded `.git` directory. In that case, pass the specific non-secret revision the plugin needs or arrange for the version to be generated explicitly. Do not make the whole repository an input just to supply one value.

**Key points**
- Order dependent operations by how often their inputs change, subject to what each operation actually needs.
- `COPY . .` makes unrelated files potential inputs to expensive work.
- Use `.dockerignore` to keep generated files, local settings, and credentials out of the context.

## Build a Java Image You Can Test

Use a single-module project to make cache behavior easy to see. The application only prints a message, so you can tell whether the resulting image contains your source edit without involving a web server or a database.

`src/main/java/com/example/orders/OrdersMain.java`:

```java
package com.example.orders;

public final class OrdersMain {

    private OrdersMain() {
    }

    public static void main(String[] args) {
        System.out.println("Orders service ready");
    }
}
```

The Maven descriptor names the output `orders.jar`. It also declares one dependency so that dependency resolution has work to do. The Java class does not use it; that keeps the example focused on build behavior rather than dependency packaging. This particular JAR can run with `java -cp` because the main class needs only the JDK at runtime.

`pom.xml`:

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>orders</artifactId>
    <version>1.0.0</version>

    <properties>
        <maven.compiler.release>25</maven.compiler.release>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.apache.commons</groupId>
            <artifactId>commons-lang3</artifactId>
            <version>3.17.0</version>
        </dependency>
    </dependencies>

    <build>
        <finalName>orders</finalName>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.14.1</version>
            </plugin>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-dependency-plugin</artifactId>
                <version>3.9.0</version>
            </plugin>
        </plugins>
    </build>
</project>
```

The Dockerfile uses two stages. A stage starts at `FROM` and has its own filesystem. The `build` stage has Maven and a JDK. The second stage has a Java runtime and receives just the JAR. This separation makes it possible to keep Maven’s repository in the build-stage cache without shipping it in the final image.

```Dockerfile
# syntax=docker/dockerfile:1
FROM maven:3.9-eclipse-temurin-25 AS build
WORKDIR /workspace

COPY pom.xml ./
RUN mvn -B dependency:go-offline

COPY src/ src/
RUN mvn -B verify

FROM eclipse-temurin:25-jre
WORKDIR /app
COPY --from=build /workspace/target/orders.jar ./orders.jar
ENTRYPOINT ["java", "-cp", "/app/orders.jar", "com.example.orders.OrdersMain"]
```

```mermaid
flowchart LR
    M["Maven base"] --> P["Copy project descriptor"]
    P --> R["Resolve dependencies"]
    R --> S["Copy source"]
    S --> B["Build orders.jar"]
    J["Java runtime base"] --> F["Copy orders.jar"]
    B --> F
    F --> I["Set entry point"]
```
1. `Maven base` supplies Java and Maven. `Copy project descriptor` adds `pom.xml` to that build-stage filesystem.
2. `Copy project descriptor` feeds `Resolve dependencies`. Maven writes downloads to its local repository before any Java source is present.
3. `Resolve dependencies` feeds `Copy source`. The build filesystem gains `src` and retains the previously downloaded files.
4. `Copy source` feeds `Build orders.jar`. Maven runs the lifecycle through `verify`, producing `target/orders.jar` and running any checks configured for that lifecycle.
5. `Java runtime base` and `Build orders.jar` both feed `Copy orders.jar`. The former supplies the destination filesystem; the latter supplies the one file to copy. Maven and its repository stay in the build stage.
6. `Copy orders.jar` feeds `Set entry point`. The final image configuration records the command Docker will use to start the application.

`dependency:go-offline` asks Maven to resolve dependencies and plugins ahead of the build. It does not force the later `verify` command to run offline. A plugin can still need an artifact that the earlier goal did not fetch. If offline operation is a requirement, verify it explicitly with `mvn -B -o verify` after priming the repository; do not infer it from the goal name.

This split fits a single-module project. A multi-module build may also need child POMs, a parent POM, and files under `.mvn` during dependency resolution. Copy those early if they affect Maven’s configuration. The rule is to copy all the inputs the early operation needs, not to copy exactly one file.

**Key points**
- Resolve dependencies before copying frequently edited source.
- A stage boundary lets build tools stay out of the final image without losing their build-stage cache.
- Treat `dependency:go-offline` as preparation, not proof that the build can run offline.

## Under the Hood

When you run `docker build`, Docker submits a build to BuildKit, the builder used for this example. A Dockerfile frontend reads the recipe and translates it to a graph called Low-Level Build, or LLB. A graph is a set of operations with links that say which results each operation needs. It can represent two base images independently even if their `FROM` lines appear far apart in the file.

BuildKit’s solver evaluates that graph. The executor runs commands such as Maven when the solver cannot reuse an existing result. A filesystem snapshot is a reference to the files visible at a particular point in the build. BuildKit can pass a snapshot from one operation to another without first exporting it as a published image layer.

```mermaid
sequenceDiagram
    participant C as Docker CLI
    participant B as BuildKit build service
    participant F as Frontend
    participant S as Solver
    participant K as Cache
    participant E as Executor
    participant X as Image exporter
    C->>B: Submit build request and make local inputs available
    B->>F: Invoke frontend with access to Dockerfile and context
    F->>S: Supply operation graph
    S->>K: Look up operation inputs
    alt Cache hit
        K-->>S: Return result reference
    else Cache miss
        K-->>S: No matching result
        S->>E: Run Maven with input files
        E-->>S: Report command success
        S->>K: Record reusable result
    end
    S-->>B: Return solved build result
    B->>X: Export image from build result
    X-->>B: Return export response
    B-->>C: Report export result
```
1. `Docker CLI` submits the build request to BuildKit and makes the local inputs available through the build session. BuildKit invokes `Frontend`, which applies the `.dockerignore` rules to the local context; a `COPY` from that context cannot read excluded files.
2. `Frontend` supplies an operation graph to `Solver`. The graph specifies what must precede the Maven command and which stage supplies the JAR.
3. `Solver` asks `Cache` for a suitable result for the operation and its relevant inputs. This diagram follows a Maven `RUN`; file copies and image sources have their own operations.
4. On `Cache hit`, `Cache` returns a result reference to `Solver`. No Maven process starts for that operation.
5. On `Cache miss`, `Cache` reports that no matching result is available. `Solver` asks `Executor` to run Maven with the input filesystem.
6. `Executor` reports that the command succeeded. BuildKit’s execution operation commits the output filesystem snapshot, and `Solver` records the resulting reference in `Cache` for future builds.
7. `Solver` returns the solved build result. BuildKit passes it to the image exporter and returns the export response to `Docker CLI`. A stored build result does not have to be part of the exported image.

For a `COPY` from the local context, BuildKit checks the selected files and relevant metadata. Changing file contents can invalidate the copy; changing only a file’s modification time does not. That is why `touch pom.xml` is not a reliable experiment for forcing a miss. Make a real content change instead.

For `RUN mvn -B dependency:go-offline`, Docker knows the command and the inputs passed to the operation, including its parent filesystem result. It does not ask a Maven repository whether the same coordinate now points to different bytes. If the operation hits the cache, there is no Maven process and no network check. A warm build and a fresh build can therefore disagree when inputs outside the graph are mutable.

The order of work follows the graph, not a promise to use one thread or one process for the whole build. Independent work can proceed concurrently when the builder has capacity. Within the `build` stage, however, `verify` needs the result of the source copy, so it cannot start before that result is available. On a miss, the executor starts the shell-form `RUN` command in the build environment; the Maven launcher starts the JVM that runs Maven. On a hit there is no Maven JVM for that step.

An exported image contains configuration and an ordered list of filesystem changes. A registry stores the exported layer blobs by digest, a hash of their content, so it can reuse a blob it already has. That is a different lookup from “Can this Maven invocation be skipped?” The image exporter needs the runtime base and the copied JAR, not every snapshot that helped produce them. Pushing the final image alone does not export all the build-stage results you might want on another runner.

### See It Yourself

Build twice with plain progress so the step names and cache decisions stay visible in your terminal:

```bash
docker build --progress=plain -t orders:cache-demo .
docker build --progress=plain -t orders:cache-demo .
docker run --rm orders:cache-demo
docker image history orders:cache-demo
```

In the second build, look for `CACHED` on the dependency-resolution and verification operations if the same builder still has their results and the inputs have not changed. Next, change the printed string in `OrdersMain.java` and repeat the build and run. The dependency-resolution operation can remain cached; verification must account for the new source. The container prints the new string.

Then add a harmless XML comment to `pom.xml` and build again. The descriptor copy receives different bytes, even though the list of dependencies is the same. Watch `dependency:go-offline` run again. Finally, inspect `docker image history`: the final image’s history is not a log of the Maven stage. Use build progress to diagnose skipped work and image history to inspect the exported image.

**Key points**
- The frontend builds an operation graph; the solver checks for reusable results before starting commands.
- A cache hit skips the process entirely, including its network requests.
- Filesystem snapshots, cached build results, and exported image layers serve different purposes.

## Design for Cold Builds and CI

A cold build is a build with no useful cached results for its inputs. A warm build has some. The first build on your laptop, a new CI runner, a changed base image, and a build after cache cleanup can all expose cold paths that your usual development loop hides.

There are two different ways to make a cold path less expensive. An exported build cache transfers reusable operation results between builders. A cache mount gives a running build command access to a writable directory retained by the builder. Use the former when you want to skip an operation on another runner. Use the latter when you want a command that **must run** to reuse downloaded files.

```mermaid
flowchart TD
    B["Build request"] --> H{"Reusable operation result?"}
    H -->|Yes| R["Reuse result"]
    H -->|No| M{"Maven cache mount warm?"}
    M -->|Yes| W["Run Maven with saved files"]
    M -->|No| C["Run Maven and fetch files"]
    W --> J["Produce build result"]
    C --> J
```
1. `Build request` reaches `Reusable operation result?`. BuildKit checks the operation’s inputs against the results it can access, including any cache it imported.
2. On `Yes`, `Reuse result` supplies the previous output. Maven never opens its repository because it does not run.
3. On `No`, this example starts a Maven operation and asks `Maven cache mount warm?`. A warm mount contains some of the repository files Maven needs.
4. On `Yes`, `Run Maven with saved files` uses those downloads and fetches anything missing. It still executes the requested lifecycle.
5. On `No`, `Run Maven and fetch files` starts without useful saved artifacts. The build now depends on the required repositories being reachable unless some other configured source supplies the files.
6. Both Maven paths lead to `Produce build result` if the command succeeds. Files written to the mounted repository are not part of that operation’s filesystem output.

### Use a Mount Where Misses Are Common

Suppose developers change the POM often. The dependency step will miss repeatedly, and the earlier Dockerfile stores downloads in a snapshot tied to each descriptor result. On a persistent builder, you can instead retain Maven’s repository across different descriptor versions. Replace the `build` stage with this one and keep the runtime stage unchanged:

```Dockerfile
# syntax=docker/dockerfile:1
FROM maven:3.9-eclipse-temurin-25 AS build
WORKDIR /workspace

COPY pom.xml ./
COPY src/ src/
RUN --mount=type=cache,id=orders-maven,target=/root/.m2/repository,sharing=locked \
    mvn -B verify
```

The mount targets the repository directory, not all of `.m2`. On a source edit, `verify` still runs, but Maven sees the artifacts fetched by earlier executions on that builder. This version deliberately combines resolution and verification into one command. There is no separate prefetch hit to depend on, and the command can start with an empty mount.

`sharing=locked` allows one build operation at a time to use that cache mount. It avoids concurrent writes from different builds using the same mount, but it can also queue builds that need it. On a busy shared builder, scope the cache ID to projects or trust boundaries that should share files, and check whether time spent waiting for the mount outweighs the download savings.

A cache mount is disposable. Builder cleanup can remove it. The usual registry export of build results does not carry the mutable Maven repository inside that mount. An ephemeral runner might hit `verify` from an imported cache for an unchanged source tree, yet start with an empty Maven mount the moment a source edit forces `verify` to run.

### Export Results for Fresh Runners

For fresh runners, the earlier Dockerfile without the mount offers a useful property: the resolved Maven repository is part of an intermediate filesystem result. Export the cache with `mode=max` so intermediate build-stage results can be included, not just results needed by the final image. Use a Buildx builder with the `docker-container` driver for this example.

Run these commands on a workstation or runner authenticated to a registry you can write to. Replace the example registry host and repository paths with yours. Create the named builder once per runner; subsequent builds on that runner can select it by name.

```bash
docker buildx create --name orders-ci --driver docker-container

docker buildx build --builder orders-ci --progress=plain \
  --cache-from type=registry,ref=registry.example.com/team/orders:build-cache \
  --cache-to type=registry,ref=registry.example.com/team/orders:build-cache,mode=max \
  --tag registry.example.com/team/orders:ci \
  --push .
```

The cache and runnable image have different tags. The first build has no usable cache to import until a build successfully exports one. On later runners, a matching dependency result can be imported even when the Java source changes. Remote cache still costs time to transfer and space to retain; it pays off when those costs are lower than rerunning the operations it saves.

Take care with shared cache destinations. Two jobs exporting to the same tag are not appending safely to a shared history; each can replace what the tag points to. Use branch-specific cache tags when concurrent writers would compete, or let a designated job update the shared tag. Restrict access to caches that contain intermediate proprietary files. `mode=max` intentionally exports more than the runtime image contains.

**Key points**
- Export operation results to skip work across builders; mount directories to save work inside a running command.
- A cache mount may be empty or contended. The build must still work without saved files.
- On disposable runners, measure whether importing intermediate results beats resolving dependencies again.

## What the Build Cache Is NOT

```mermaid
flowchart LR
    C["Build cache"] -->|Does not refresh| U["Upstream inputs"]
    C -->|Does not erase| L["Earlier layer contents"]
    C -->|Does not store| R["Runtime state"]
```
1. `Build cache` does not refresh `Upstream inputs`. If an operation is reused, a repository or base-image update does not reach into the prior result and change it.
2. `Build cache` does not erase `Earlier layer contents`. A final filesystem can hide a file that remains in a lower layer.
3. `Build cache` does not store `Runtime state`. Data created by a running container is separate from the operation results used to build its image.

### Not a Freshness Policy

A warm cache answers “Can I reuse this result?” It does not answer “Did this base tag move?” or “Did Maven publish a new snapshot?” Decide separately when to refresh inputs and whether you want an exact repeat of a previous build.

For a deliberate refresh using the example’s tag-based bases, request both a fresh base-image check and a build that does not reuse instruction results:

```bash
docker build --pull --no-cache --progress=plain -t orders:refresh .
```

`--pull` asks Docker to check the base references for newer images. `--no-cache` makes Docker execute the build rather than reuse the instruction results. Neither flag is a cleanup command for the builder’s cache storage. If your goal is reproducibility rather than a refresh, record base-image digests in the Dockerfile and use explicit versions for dependencies and plugins. Update those inputs deliberately rather than relying on a tag to stand for fixed content.

Do not make every developer build use `--no-cache` to solve an occasional stale-input problem. That shifts the cost to every edit and still leaves a mutable dependency mutable. If the build needs to observe a changing input, represent the desired version in a file or reference the builder actually checks.

### Not a Way to Undo a Layer

Deleting a file in a later layer makes it absent from the final filesystem view. It does not remove the file’s bytes from the earlier layer that added it. The wrong example below deletes a temporary JDK module listing in a separate instruction; use the right example when the file is only needed during that command.

```Dockerfile
FROM eclipse-temurin:25-jdk

RUN java --list-modules > /tmp/java-modules.txt
RUN test -s /tmp/java-modules.txt && rm /tmp/java-modules.txt
```

```Dockerfile
FROM eclipse-temurin:25-jdk

RUN java --list-modules > /tmp/java-modules.txt \
    && test -s /tmp/java-modules.txt \
    && rm /tmp/java-modules.txt
```

In the second version, the file is gone before the operation’s filesystem change is captured. If a file arrives through `COPY`, deleting it in a later `RUN` cannot undo that copy either.

For credentials, do not copy them at all. A build secret mount makes a supplied file visible only to the instruction that needs it, without adding the mount itself to the filesystem result. To use a private Maven settings file in the earlier Dockerfile, replace its `verify` instruction with:

```Dockerfile
RUN --mount=type=secret,id=maven_settings,required=true \
    mvn -B -s /run/secrets/maven_settings verify
```

```bash
docker build \
  --secret id=maven_settings,src="$HOME/.m2/settings.xml" \
  -t orders:private .
```

If dependency resolution also needs the private repository, give that instruction the same mount and settings flag. Do not print the secret or write it into build output. Secret contents also do not invalidate an operation’s cache key. If a settings change is meant to change dependency resolution, invalidate the relevant build work explicitly rather than expecting a secret rotation to do it.

### Not Runtime Storage

Once a container starts, writes to its ordinary filesystem go to a writable layer above the image. Those writes do not modify the image or become inputs to a later `docker build`. A volume is a separate storage location mounted into a container; use one, or an external data service, for state that must outlive container replacement.

For `orders`, this means logs generated by a running container and files downloaded during `mvn verify` have different owners and lifetimes. Logs belong to your runtime logging setup. Maven artifacts belong to the builder. Neither should be carried around by copying a previous container’s filesystem into a new application image.

**Key points**
- Cache reuse, upstream refresh, and reproducibility are separate decisions.
- Removing a file later does not erase its bytes from an earlier layer.
- Keep credentials out of layers and durable service data out of the build cache.

## Putting It All Together

For `orders`, start with an experiment you can repeat: a clean build, an unchanged rebuild, and a source-only rebuild. Then compare a descriptor edit. Those four cases tell you more than one fast build on a laptop whose Maven repository has been warm for weeks.

```mermaid
flowchart TD
    T["Choose a build test"] --> A["No changes"]
    T --> B["Java source changed"]
    T --> C["Project descriptor changed"]
    T --> D["Fresh builder"]
    A --> E["Check all reusable steps"]
    B --> F["Check dependency reuse"]
    C --> G["Check dependency rerun"]
    D --> H["Check cold path or cache import"]
```
1. `Choose a build test` means change one condition at a time. Keep the Dockerfile, builder, and base references stable unless the experiment calls for changing one of them.
2. With `No changes`, `Check all reusable steps`: the copy and Maven operations should hit if the previous results still exist and the relevant inputs are unchanged.
3. With `Java source changed`, `Check dependency reuse`: the descriptor and dependency-resolution operations should hit in the split Dockerfile, while the source copy and Maven verification account for the edit.
4. With `Project descriptor changed`, `Check dependency rerun`: the descriptor copy should miss and the dependency command should run. If you use the mount variant, check that Maven can still reuse artifacts that did not change.
5. With `Fresh builder`, `Check cold path or cache import`: deliberately test both no import and a valid registry cache import. The former shows that the build does not rely on hidden local state; the latter shows whether CI can reuse the expensive intermediate result.

You can create a separate builder for the cold-path check without deleting your normal development cache. `--load` loads the resulting image into the local Docker image store so you can run it. Remove the temporary builder when the check is done.

```bash
docker buildx create --name orders-cold --driver docker-container
docker buildx build --builder orders-cold --progress=plain \
  --load -t orders:cold .
docker run --rm orders:cold
docker buildx rm orders-cold
```

For day-to-day work, keep the split Dockerfile if source edits dominate and dependency resolution is expensive. Consider the mount variant if POM changes are common and builders persist. For disposable CI, try exporting the intermediate results, then compare elapsed time with and without the import; do not assume transfer is cheaper than execution.

A useful Dockerfile makes expensive operations depend on the smallest honest set of inputs. Keep the cold build correct first. Then use the cache to make unchanged work disappear without hiding when new work is required.

**Key points**
- Verify unchanged, source-only, descriptor-change, and fresh-builder behavior separately.
- Choose cache storage based on which state survives between builds and which work is expensive.
- A cold build must succeed; a warm build should skip only the work whose inputs still match.
