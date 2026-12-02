# Images, Containers and Registries

On Monday, you start a Java 25 inventory service on your laptop and get `inventory ready`. A teammate runs the same JAR on a test machine and gets `java: command not found`. You sent the application, but not the environment it expects.

On Tuesday, you put the application, its Java runtime, and its startup command into a Docker image. Your teammate starts a container from that image and gets the same message. The operating system still matters: on a Mac, Docker Desktop supplies a Linux virtual machine to run Linux containers.

On Wednesday, you start the image twice. Both runs begin with the same packaged files. A file written by the first run does not appear in the second. The two containers share a starting point, not a writable filesystem.

On Thursday, you publish the image to a registry, a service that stores and distributes images. The test machine downloads it without checking out the application repository or installing Java on the host. Now the question changes: when you say “run the inventory image,” how do you know which build the machine will get?

**An image is a read-only package of files and startup defaults, a container is an instance of that image with its own execution state and writable layer, and a registry is the service that distributes images.**

## One Build, Many Runs

Think about the difference between a recipe and what it produces. A `Dockerfile` is a text recipe for building an image. The image is the result: it already contains the files the recipe selected or produced. When you start a container, Docker does not rerun the `Dockerfile`.

An image stores filesystem changes in **layers**. A layer records additions, changes, and deletions relative to what came before. A Java base image can supply the runtime, and a layer built for your service can add the application. Images that reference the same layer can reuse its stored content rather than downloading another copy.

An image also has configuration. For example, it can name a default executable and arguments. A container adds its own settings and execution state: it can be created, running, or stopped. Stopping a container does not delete it, and a stopped container is still a container.

```mermaid
flowchart LR
    Recipe["Dockerfile"] --> Image["Inventory image"]
    Image --> Test["Test container"]
    Image --> Local["Local container"]
    Test --> TestWrite["Test writable layer"]
    Local --> LocalWrite["Local writable layer"]
```
1. `Dockerfile` gives the builder instructions. The builder produces `Inventory image`, with packaged files and startup defaults.
2. `Inventory image` supplies the same read-only starting files to `Test container` and `Local container`.
3. A write through `Test container`'s root filesystem goes to `Test writable layer` unless that path is backed by a separate mount.
4. `Local container` has its own `Local writable layer`. It does not see changes in `Test writable layer`, and neither writable layer changes `Inventory image`.

The distinction answers a practical support question: “I fixed the file inside the container. Why did the next deployment undo my fix?” You changed one container, not the image from which the next container was created. To ship that change, put it in the build inputs and produce a new image.

This model buys you a consistent starting filesystem, not a promise that every run behaves identically. An environment variable can change what the application does. A database can return different data. A container can be given less memory than it needs. Start with “same image means same packaged inputs,” not “same image means same outcome.”

**Key points**
- A `Dockerfile` is a recipe; an image is the result.
- An image supplies shared read-only content; each container has separate state.
- Fixing a file inside one container does not fix the next deployment.

## Build and Run a Java Image

Create `src/main/java/com/example/inventory/InventoryApp.java`. This is intentionally a command-line program: it runs, prints an observation, and exits. The first run writes a file; the second can check whether that file is present.

```java
package com.example.inventory;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class InventoryApp {
    private InventoryApp() {
    }

    public static void main(String[] args) throws IOException {
        Path marker = Path.of("/tmp/inventory-marker.txt");

        if (args.length == 1 && args[0].equals("write")) {
            Files.writeString(marker, "inventory ready\n");
            System.out.println("wrote marker: " + marker);
            return;
        }

        System.out.println("inventory ready; marker exists: " + Files.exists(marker));
    }
}
```

From the project directory, compile with Java 25 and package the classes into a runnable JAR, a Java archive whose metadata identifies the main class.

```bash
mkdir -p build/classes
javac --release 25 -d build/classes \
  src/main/java/com/example/inventory/InventoryApp.java
jar --create --file build/inventory.jar \
  --main-class com.example.inventory.InventoryApp \
  -C build/classes .
```

Save these instructions as `Dockerfile`. A **base image** supplies the initial files and configuration on which this image is built. Here it supplies Java 25. Only the JAR is copied from the project; neither the source tree nor a Java compiler from your host is needed to run the result.

```Dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY build/inventory.jar /app/inventory.jar
ENTRYPOINT ["java", "-jar", "/app/inventory.jar"]
```

`ENTRYPOINT` sets the program that runs by default. The JSON array is the **exec form**: Docker passes an executable and separate arguments rather than asking a shell to interpret a command string. In this example, `write` after the image reference becomes an extra argument to the Java application.

You need a running Docker Engine configured for Linux containers and access to the base image in its registry. The final `.` in the build command selects the **build context**, the directory the builder can read files from for instructions such as `COPY`. A **tag** is a named pointer to an image. Here, `1.0.0` is the tag you give the local image.

```bash
docker build --tag inventory:1.0.0 .
docker run --rm inventory:1.0.0 write
docker run --rm inventory:1.0.0
```

```mermaid
flowchart LR
    Source["InventoryApp source"] --> Jar["Runnable JAR"]
    Jar --> Image["inventory:1.0.0"]
    Base["Java 25 base image"] --> Image
    Image --> Write["Run with write"]
    Image --> Check["Run without arguments"]
```
1. `InventoryApp source` is compiled and packaged into `Runnable JAR`. That archive names the class Java should start.
2. `Runnable JAR` supplies the application files for `inventory:1.0.0`.
3. `Java 25 base image` supplies the runtime files for `inventory:1.0.0`, so the host does not need Java to run the container.
4. `Run with write` starts a new container from `inventory:1.0.0`. The application writes the marker and exits. `--rm` asks Docker to remove that container when it exits.
5. `Run without arguments` starts another container from `inventory:1.0.0`. It checks for the marker instead of writing it and then exits.

The first run prints `wrote marker: /tmp/inventory-marker.txt`. The second prints `inventory ready; marker exists: false`. You would also get `false` if you kept the first container: `--rm` makes cleanup convenient, but the separate writable layers are what prevent one run from seeing the other's marker.

A stopped container does not necessarily mean a crash. The executable Docker starts is the container's main process; in this example it is Java. When Java finishes `main` and exits, the container stops. A web service stays running because its process keeps serving requests, not because Docker keeps an exited program alive.

**Key points**
- Compile the JAR before building this image; the `Dockerfile` copies the finished artifact.
- Arguments after the image reference are appended to this exec-form `ENTRYPOINT`.
- Each `docker run` creates a new container, even when the image reference is unchanged.

## Under the Hood

An **image reference** tells Docker what to find. `registry.example.com/backend/inventory:1.0.0` identifies a registry host, a repository named `backend/inventory`, and a tag named `1.0.0`. An image **repository** is a named collection of related images in a registry, not the Git repository that holds your source code. `example.com` is a placeholder in this lesson; substitute a registry and repository you can access.

A **digest** is a content fingerprint, usually written as `sha256:` followed by hexadecimal characters. Tags are names a registry can move to different content. Digests identify particular bytes. In the Open Container Initiative (OCI) image format, a **manifest** describes one image by referencing its configuration and filesystem layers. An **image index** can point to several manifests, typically one per supported **platform**, a combination such as Linux and ARM64.

Those documents use **descriptors**: records carrying a content type, a size, and a digest. The registry does not have to send an entire image in one response. Docker can fetch the manifest, read the descriptors, and request only the content it needs. The actual configuration and layer contents are stored as **blobs**, objects addressed by their digests.

### From Reference to Process

The Docker command line is a client. It sends requests to `dockerd`, the Docker Engine daemon, using the Docker Engine API. A **daemon** is a long-running service; it can keep managing containers after an individual command finishes. Docker Engine uses `containerd` to manage container execution and, with its containerd image store, to manage image content and unpacked filesystem state as well. Docker Engine 29 uses that image store by default for fresh installations; an upgraded installation can still use the older storage backend.

A **snapshot** is a managed filesystem view. On a typical Linux setup using the `overlayfs` snapshotter, the container's root filesystem combines read-only image content with a writable upper layer. A **shim** is a small supervisor in the container runtime stack. With the standard Linux `runc` setup, `containerd-shim-runc-v2` launches the low-level runtime and continues to supervise the container process after the runtime command returns. The diagram groups the daemon and `containerd` under `Engine`, and the shim and `runc` under `Runtime`.

```mermaid
sequenceDiagram
    participant CLI as CLI
    participant E as Engine
    participant R as Registry
    participant RT as Runtime
    participant J as Java
    CLI->>E: Create using local image
    E-->>CLI: Image missing
    CLI->>E: Pull image
    E->>R: Request manifest or index for the reference
    R-->>E: Return manifest or index
    opt Response is an index
        E->>E: Select the target platform manifest
        E->>R: Request selected manifest by digest
        R-->>E: Return selected manifest
    end
    E->>R: Get missing config and layer blobs
    R-->>E: Return content
    E-->>CLI: Pull complete
    CLI->>E: Create again with run options
    E-->>CLI: Return container ID
    CLI->>E: Start container
    E->>RT: Start task with root filesystem
    RT->>J: Execute Java entrypoint
    J-->>RT: Exit with status
    RT-->>E: Report task exit
    E-->>CLI: Return exit status
```
1. `CLI` asks `Engine` to create a container using a local image reference. In this example the image has not been pulled or built on this machine.
2. `Engine` reports `Image missing`. With the default pull behavior for `docker run`, the client responds to a missing local image by asking for a pull. If the image is already local, this pull branch is skipped.
3. `CLI` requests `Pull image`. It is still orchestrating the same `docker run`; there is no Java process yet.
4. `Engine` requests the manifest or index for the reference, and `Registry` returns the document.
5. If the document is an index, `Engine` selects the target platform and requests the corresponding manifest by digest. `Registry` returns that manifest. Whether returned directly or selected from an index, the image manifest contains the configuration and layer descriptors.
6. `Engine` asks `Registry` for missing configuration and layer content. Content already present in the active image store can be reused; it does not need another download just because there is a new tag.
7. `Registry` returns the requested content. The receiving image stack verifies content against the digests and makes the layers available as filesystem snapshots in the containerd-backed setup. A digest check detects bytes that do not match the descriptor; it does not tell you whether those bytes are trustworthy.
8. `Engine` reports `Pull complete` to `CLI`. At this point the image is available locally, but the pull has not started an application.
9. `CLI` asks `Engine` to create the container again. `Engine` combines the image configuration with the options for this run and prepares the container's writable filesystem state.
10. `Engine` returns a container ID to `CLI`. The ID identifies this instance rather than the image, and creation alone has not run the entrypoint.
11. `CLI` tells `Engine` to start the container. For a foreground `docker run` such as the example, the client attaches to the output streams before start and waits for the result.
12. `Engine` starts the execution task through `Runtime`, with the prepared root filesystem and process configuration.
13. `Runtime` executes the Java entrypoint. The Linux kernel runs Java as a process; the JVM starts its own threads as needed. There is not a Docker daemon thread executing `InventoryApp.main`. With this exec-form entrypoint and no separate init process, Java is process ID 1 as seen from inside the container.
14. `Java` exits with a status. Returning normally from this small program produces a successful exit; a startup failure or an uncaught exception can end it unsuccessfully.
15. `Runtime` reports the task exit to `Engine`. The daemon can record the container as stopped and remove it if it was started with `--rm`.
16. `Engine` makes the exit status available to `CLI`, which uses it as the result of the foreground run.

What the build produces and what the runtime creates are different. The builder produces image files and configuration before deployment. A pull may prepare the underlying filesystem snapshots before a container is created. The container's writable state is prepared for that instance, and Java starts only when the container starts.

The read/write split is why starting a second container does not require a second download or a full copy of the image. Under `overlayfs`, reads can come from the shared lower layers. New files go into the upper layer. Modifying a file that exists only in a lower layer can first require copying it up. That is a cost you can encounter even though starting the container did not copy every file.

### See It Yourself

Split `docker run` into `docker create` and `docker start`. That puts an observation point between creating the container and executing Java. Use a new name if you already have a container named `inventory-trace`.

```bash
docker image inspect inventory:1.0.0 --format '{{json .Config.Entrypoint}}'
docker create --name inventory-trace inventory:1.0.0 write
docker container inspect inventory-trace --format '{{.State.Status}}'
docker start --attach inventory-trace
docker container inspect inventory-trace \
  --format '{{.State.Status}} {{.State.ExitCode}}'
docker container diff inventory-trace
docker rm inventory-trace
```

The first inspection shows the image's entrypoint array. The first state inspection reports `created`; after `docker start --attach` completes, the next reports `exited 0`. In the filesystem diff, look for `/tmp/inventory-marker.txt`, reported as an addition. You may see other changed paths too. Because this container was not created with `--rm`, you can inspect its writes even after Java has stopped.

**Key points**
- A manifest describes an image; an index can point to a separate manifest for each platform.
- A pull makes image content available; create prepares an instance; start executes its program.
- Docker manages the execution, but Java runs as a process under the Linux kernel.

## Publish Without Guessing What Will Run

Publishing is more than copying files to a server. You are also choosing a reference that another machine will use later. An ambiguous reference can cause two healthy machines to run different builds while both report that they are running `inventory:latest`.

Here is the brittle release pattern. Assume you have signed in to the registry with `docker login registry.example.com` and have permission to push to `backend/inventory`.

```bash
docker tag inventory:1.0.0 registry.example.com/backend/inventory:latest
docker push registry.example.com/backend/inventory:latest

# Wrong for a reproducible release: latest can move or already be cached.
docker run --rm registry.example.com/backend/inventory:latest
```

`latest` is an ordinary tag, not a request to find the newest build. It is the default tag if you omit both a tag and a digest. With the default pull policy, Docker uses a locally available image for that reference instead of checking whether a registry tag has moved. Even forcing a fresh pull would only answer “what does this tag point to now?” A second machine asking later can get a different answer.

```mermaid
flowchart LR
    Early["First push"] --> Tag["latest tag"]
    Tag --> A["Build A at first"]
    Later["Second push"] --> Tag
    Tag --> B["Build B afterward"]
    Pin["Recorded digest for A"] --> A
```
1. `First push` publishes an image and sets `latest tag` to `Build A at first`.
2. `Second push` updates `latest tag` to `Build B afterward`. The two outgoing arrows show the tag at different times, not two simultaneous targets.
3. `Recorded digest for A` still identifies `Build A at first`. The tag move does not change the digest, but the registry must still retain that content for a new machine to pull it.

A version tag makes the release readable. For a deployment that must run what you tested, record the manifest or index digest reported when you push, then run the release by that digest. Do not substitute the local image ID shown by `docker image ls`: what that ID represents depends on the local image store (the classic store shows a configuration digest), so it is not guaranteed to be the digest of the registry manifest or index.

```bash
docker tag inventory:1.0.0 registry.example.com/backend/inventory:1.0.0
docker push registry.example.com/backend/inventory:1.0.0

read -r -p 'Digest from the release push, including sha256: ' RELEASE_DIGEST
# Right for a reproducible release: address the published content directly.
docker run --rm "registry.example.com/backend/inventory@${RELEASE_DIGEST}"
```

The `read` line is for Bash. On a release system, store the digest in the release record and pass it in without an interactive prompt. A version tag such as `1.0.0` is still movable unless the registry enforces an immutability rule. Recording the digest is useful even with such a rule: it tells you exactly what was approved.

Pinning an index pins the set of platform manifests it references; an ARM64 machine and an AMD64 machine can still select different members of that set. A normal build on your laptop should not be assumed to produce both. If the target platform is missing, a pull from an index may fail to find a match. If incompatible binaries reach execution without suitable emulation, startup can fail with an executable format error. Check the production platform before promoting a laptop build.

There is also a load cost. A single prewarmed machine can make a release look cheap because the Java base layers are already local. Many fresh nodes starting at once may all need those layers. Network throughput, registry limits, disk space, and unpacking can delay the rollout before any request reaches Java. Reuse a common base where it makes sense, keep unnecessary files out of the image, and test a cold pull on the target infrastructure.

Finally, a pinned application image and a repeatable build are different goals. Running a recorded digest selects published content. Rebuilding the same `Dockerfile` later can pick up a different `eclipse-temurin:25-jre` because the base tag can move. Pin the base by digest when that difference matters, and arrange to update the pin deliberately so runtime fixes do not get stuck outside your release process.

**Key points**
- Use version tags for humans and recorded registry digests for deployments.
- Verify the target platform and test with a cold image store, not just a warm laptop.
- Retain the content behind deployed digests; a digest is not a backup.

## What an Image Is NOT

### Not a Running Service

Building or pulling an image does not start Java. Even creating a container is not enough: `docker create` gives you an instance that has not started. If you need to know whether a service is running, inspect the container state rather than looking for a local image tag.

```bash
docker image ls inventory
docker container ls
docker container ls --all
```

The first command lists matching local images. The second lists running containers; the third also shows stopped and newly created containers that have not been removed. This distinction keeps you from diagnosing “Docker lost my image” when what actually happened is that the program exited.

### Not a Backup

The image contains the starting files, not whatever the program writes later. In the inventory example, restarting the same retained container would preserve its writable layer; replacing that container with a fresh one would not. Neither behavior is a sensible backup policy.

For data that must outlive an instance, use a separate storage location and back it up explicitly. A Docker **volume** is storage managed separately from the container's writable layer and attached at a path in the container. In this lab you can attach a named volume at `/tmp` to make the same marker visible to two replacement containers. Mounting an entire temporary directory is only for this demonstration; give real application data a dedicated path.

```bash
docker volume create inventory-demo-data
docker run --rm \
  --mount type=volume,source=inventory-demo-data,target=/tmp \
  inventory:1.0.0 write
docker run --rm \
  --mount type=volume,source=inventory-demo-data,target=/tmp \
  inventory:1.0.0
docker volume rm inventory-demo-data
```

The second run now prints `inventory ready; marker exists: true`. Both containers were removed, but both mapped `/tmp` to the same volume. The last command removes that volume and its test data.

### Not a Secret Store

An image goes where your application goes: developer machines, build agents, registries, and production hosts. Anyone who can fetch the image can inspect its configuration and layers. Do not put production credentials in those artifacts. In particular, deleting a file in a later build step does not remove copies already recorded in an earlier layer.

```Dockerfile
FROM eclipse-temurin:25-jre
COPY credentials.properties /tmp/credentials.properties
RUN rm /tmp/credentials.properties
```

This is the wrong pattern: the second instruction puts the secret into an image layer, and the third instruction only removes it from the combined view. The right pattern for credentials needed by the running application is to build an image that never copies them, then supply them at runtime through your deployment's secret mechanism. For example, a local development tool can provide a read-only mounted file. The inventory program does not read credentials; this command only demonstrates how the file reaches a container without entering its image.

```bash
docker run --rm \
  --mount "type=bind,source=${PWD}/local-dev-credentials.properties,target=/run/inventory-credentials.properties,readonly" \
  inventory:1.0.0
```

A **bind mount** maps an existing path on the Docker host into the container. This demonstration assumes a local Docker setup and a pre-existing disposable development credentials file at the source path. Read-only protects the file against writes through that mount, not against reads by the container. If a real secret was already pushed in an image, rotate it rather than relying on a new build to undo the exposure.

```mermaid
flowchart LR
    Start["Inventory container"] --> Run["Inspect container state"]
    Start --> Data["Store data separately"]
    Start --> Secret["Supply credentials at runtime"]
```
1. `Inventory container` starts from an image, but its current condition is specific to the instance. `Inspect container state` tells you whether Java actually started and whether it exited.
2. `Store data separately` keeps files that must survive replacement outside the instance's writable layer. A named volume can do that for the marker; backups are still a separate responsibility.
3. `Supply credentials at runtime` makes each deployment responsible for its secret values without adding those values to the image it distributes.

**Key points**
- Image presence tells you nothing about whether its application is currently running.
- Storage that must survive container replacement belongs outside its writable layer.
- If a secret enters an image layer, deleting it in a later layer does not undo the exposure.

## Putting It All Together

Suppose you are shipping the inventory application to a clean Linux test machine. Build the JAR, build the image, and run it locally. Publish the tested image under a release tag and record the digest. On the test machine, pull and run that digest. The machine needs Docker and access to the registry, not the Java source or the host's own JDK.

```mermaid
flowchart LR
    Build["Build image"] --> Verify["Run local check"]
    Verify --> Publish["Publish release"]
    Publish --> Record["Record digest"]
    Record --> Pull["Pull on test host"]
    Pull --> Start["Start test container"]
```
1. `Build image` packages the compiled inventory JAR with the Java runtime and startup defaults.
2. `Run local check` starts a fresh instance and confirms the expected behavior, including the successful process exit.
3. `Publish release` uploads or reuses content in the registry and associates it with a readable release tag.
4. `Record digest` captures the identity of the published manifest or index instead of assuming the tag will never move.
5. `Pull on test host` fetches the recorded content for the target platform before you ask the application to start.
6. `Start test container` creates a fresh instance from that local content. The test host applies its own runtime settings without modifying the image.

On the test host, use the release digest stored by the publishing step. Pulling explicitly separates download and unpacking failures from application startup failures. `--pull=never` makes the second command use local content only, so it will fail if the expected image was not made available to that Docker Engine.

```bash
read -r -p 'Recorded release digest, including sha256: ' RELEASE_DIGEST
RELEASE_REF="registry.example.com/backend/inventory@${RELEASE_DIGEST}"

docker pull "$RELEASE_REF"
docker run --rm --pull=never "$RELEASE_REF"
```

If the pull fails, check the exact reference, registry access, and platform before debugging Java. If the pull succeeds but the run fails, look at the container's output and exit status. Omit `--rm` during diagnosis if you need to inspect the stopped instance. If the run succeeds but a file from yesterday is missing, check where yesterday's process wrote it and whether that path was mounted. Each symptom points to a different object: the distributed image, the running instance, or its storage.

For this application, success is `inventory ready; marker exists: false` on a machine that has never seen your source tree. You have distributed the packaged runtime, started a fresh instance, and made the release identity explicit. That is the line to keep clear as you move on to Docker commands: some commands select or move an image, while others create, start, or inspect a container.

**Key points**
- Build and verify the image before publishing it; promote it by digest rather than rebuilding per environment.
- Separate pull failures from startup failures by pulling and running in distinct steps.
- Diagnose the right object: registry reference, local image, container process, or mounted storage.
