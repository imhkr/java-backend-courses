# Essential Docker Commands

Your Spring Boot book catalog starts from your terminal. A teammate checks out the same code, runs it, and gets a different result: another program already uses port `8080`. You need a way to give both machines the same application and Java runtime without requiring them to use the same laptop port.

You package the catalog as a Docker image: a read-only filesystem with the Java runtime, your application, and a default command. Your teammate runs that image and reaches the catalog on laptop port `8081`. The application still listens on `8080`; Docker forwards the connection.

The first attempt at an update is less obvious. You rebuild the image, restart the catalog, and still get the old response. The build changed what a **new** instance would use. The restart brought back the **existing** instance.

Once you can tell those two objects apart, the terminal becomes easier to read. You know where to look when an image is missing, where to find the output from a crashed process, and why a process can be running before it answers a request.

**Essential Docker commands let you manage images, manage containers—individual instances created from images—and check what those instances actually do.**

## Images, Containers, and Names

Docker Engine is the service that stores images and runs containers. The `docker` command is its command-line client, or CLI. The client sends requests to an Engine; it does not run the catalog itself. Use a local Engine for this lesson so the ports you publish are reachable from the machine where you type `curl`.

A registry is a server that distributes images. It groups related images under a repository name, such as `eclipse-temurin`. A tag is a label in that repository, such as `25-jre`. The reference `eclipse-temurin:25-jre` selects that tag. Docker uses Docker Hub for this reference because it does not specify a registry host.

```mermaid
flowchart LR
    R["Registry"] -->|"docker pull"| I["Local image"]
    I -->|"first docker run"| A["catalog container"]
    I -->|"second docker run"| B["catalog-preview container"]
```

1. `docker pull` asks the Engine to retrieve an image from the **Registry** and make it available as a **Local image**.
2. The first `docker run` uses the **Local image** to create and start the **catalog container**. The image stays available for future runs.
3. The second `docker run` uses the same **Local image** to create and start the **catalog-preview container**. The two containers have separate processes and separate writable filesystems, even though they share the read-only image contents.

Start by checking which Engine you are talking to and getting the base image, the starting filesystem for the catalog image:

```bash
docker context show
docker version
docker pull eclipse-temurin:25-jre
docker image ls eclipse-temurin
docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' eclipse-temurin:25-jre
```

A context is a named connection configuration for the CLI. If `docker version` reports client information but cannot reach the server, fix the Engine connection before changing any application code. On a laptop running Docker Desktop, first check that Docker Desktop is running. `docker image ls` lists images on the connected Engine, not all images available in the registry. The last command inspects one local image and prints its ID and platform, the operating system and processor architecture it targets.

An image's contents do not change in place, but a tag can move to another image. The same `25-jre` reference can select a newer Java 25 runtime after the publisher updates the tag and you pull it again. Also, leaving the tag out of a name such as `eclipse-temurin` selects `latest`; that is a tag name, not an instruction to find the most recent release.

Keep the names in this lesson separate: `catalog:dev` will identify an image by repository and tag, and `catalog` will name a container. Image commands take the former; commands such as `docker logs` and `docker stop` take the latter. Giving them related names is convenient, but Docker does not treat them as the same object.

**Key points**
- `docker pull` retrieves an image; it does not start a container.
- `docker image ls` and `docker image inspect` describe images on the connected Engine.
- A tag can move, but an existing container keeps the image it was created from.

## Build, Run, and Observe

The catalog needs one route so you can prove that a request reached Java. Build it with Java 25 and a Gradle 9 release that runs on Java 25. The build produces a JAR, a Java archive containing the application and its dependencies. Docker packages that file with the runtime; it does not compile the source in this example.

```mermaid
flowchart LR
    S["Java source"] -->|"gradle bootJar"| J["catalog.jar"]
    J -->|"docker build"| I["catalog:dev image"]
    I -->|"docker run"| C["catalog container"]
    H["curl on laptop"] -->|"127.0.0.1:8081"| P["Published host port"]
    P -->|"forwards to port 8080"| C
```

1. `gradle bootJar` compiles the **Java source** and produces **catalog.jar**.
2. `docker build` copies **catalog.jar** into the **catalog:dev image**, alongside the Java runtime from the base image.
3. `docker run` creates and starts the **catalog container** using the **catalog:dev image** and sets up the requested port forwarding.
4. **curl on laptop**, an HTTP client, connects to the **Published host port** at `127.0.0.1:8081`.
5. The **Published host port** forwards the connection to port `8080` in the **catalog container**, where the application serves the request.

Set the project name in `settings.gradle:1`:

```groovy
rootProject.name = 'catalog'
```

In `build.gradle:1`, import Spring Boot's dependency versions and give the executable JAR a predictable name:

```groovy
plugins {
    id 'java'
    id 'org.springframework.boot' version '4.2.0'
}

repositories {
    mavenCentral()
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

dependencies {
    implementation platform('org.springframework.boot:spring-boot-dependencies:4.2.0')
    implementation 'org.springframework.boot:spring-boot-starter-webmvc'
}

tasks.named('bootJar') {
    archiveFileName = 'catalog.jar'
}
```

Put the application in `src/main/java/com/example/catalog/CatalogApplication.java:1`:

```java
package com.example.catalog;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class CatalogApplication {

    public static void main(String[] args) {
        SpringApplication.run(CatalogApplication.class, args);
    }

    @GetMapping("/catalog")
    public String catalog() {
        return "catalog online\n";
    }
}
```

In `src/main/resources/application.yml:1`, bind the server to `0.0.0.0`, which means all IPv4 interfaces visible to the application. Binding only to `127.0.0.1` **inside** the container would accept connections from the container itself but not connections forwarded to its network interface.

```yaml
server:
  address: "0.0.0.0"
  port: 8080
```

A Dockerfile is the recipe for building an image. Put this one in `Dockerfile:1`:

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY build/libs/catalog.jar catalog.jar
EXPOSE 8080
# The JSON array starts Java directly, without a shell.
ENTRYPOINT ["java", "-jar", "/app/catalog.jar"]
```

`EXPOSE 8080` documents the port the application expects to use. It does not open a laptop port. `ENTRYPOINT` sets the command Docker starts when you run the image. Starting Java directly also matters later: Docker can send the stop signal to Java rather than to a shell that may not forward it.

Run these commands from the project root:

```bash
gradle bootJar
docker build --tag catalog:dev .
docker run --detach --name catalog \
  --publish 127.0.0.1:8081:8080 catalog:dev
docker ps
docker logs --tail 30 catalog
```

The `.` in `docker build` selects the current directory as the build context, the set of files the builder can use. The `COPY` instruction looks for `build/libs/catalog.jar` in that context. If you skip `gradle bootJar`, the Docker build either fails because the file is absent or packages a JAR left by an earlier build.

`--detach` returns you to the terminal without keeping the CLI attached to the application. `--name catalog` gives this instance a stable name. Read `127.0.0.1:8081:8080` as *host address, host port, container port*, in that order. The host address here is loopback: a connection from your laptop to itself. Using it avoids publishing the lab service on all of the host's interfaces.

Once the application has started, check the actual route:

```bash
curl --fail --show-error --silent http://127.0.0.1:8081/catalog
```

The response body is `catalog online`. That proves more than `docker ps`: you reached the published port, the Java server accepted the connection, and the application handled the route. It does not prove that a future database or other dependency is ready.

**Key points**
- Build the JAR before building the image; Docker copies the file you actually built.
- `EXPOSE` describes a port; `--publish` makes it reachable through a host port.
- Detached mode returns control to your terminal, not a guarantee that HTTP is ready.

## Under the Hood

Consider the successful `docker run` from the previous section. The local image already exists, and you are using a Linux container with Docker's usual Linux runtime. On Docker Desktop, the Linux Engine and container processes run in a virtual machine; Desktop connects the published port back to your laptop. The create and start operations are still separate.

The Docker CLI talks to `dockerd`, the Engine's background process, through the Docker Engine API. Docker uses `containerd` to manage the container process lifecycle. In that runtime stack, a shim is a helper that stays with the container process, while `runc` sets up and starts the process using Linux isolation features.

```mermaid
sequenceDiagram
    participant CLI as Docker CLI
    participant Eng as dockerd
    participant CT as containerd
    participant RT as runc
    participant App as Java
    CLI->>Eng: POST /containers/create
    Eng-->>CLI: Container ID
    CLI->>Eng: POST /containers/{id}/start
    Eng->>CT: Create and start task
    CT->>RT: Set up process via shim
    RT->>App: Launch Java as PID 1
    Eng-->>CLI: Start result
```

1. The **Docker CLI** sends `POST /containers/create` to **dockerd**, carrying the image reference, the container name, and settings such as the requested port mapping.
2. **dockerd** resolves the local image and records the new container's configuration. It assigns the container a writable filesystem layer over the read-only image and returns a **Container ID**. Java has not started.
3. The **Docker CLI** sends `POST /containers/{id}/start` to start that specific container. If startup fails, the object created in the first request can still exist.
4. As part of startup, **dockerd** prepares the container's networking and asks **containerd** to create and start a task. The task represents the process being managed; it is distinct from the stored container configuration.
5. **containerd** uses the shim to invoke **runc**. The runtime sets up the container's filesystem view and Linux namespaces, which give the process separate views of resources such as process IDs and network interfaces.
6. **runc** launches **Java** using the image's entry point. In this example Java has process ID `1` inside the container, because it is the first process there and you did not ask Docker to insert an init process.
7. **dockerd** reports the **Start result** to the **Docker CLI**. A successful result means Docker started the process. It is not a response from Spring Boot.

The split between create and start explains a useful failure pattern. Docker can accept a requested port mapping during creation and fail to put it into effect at startup because another container owns the host port. The failed command may still have reserved the container name. When a retry complains that the name is already in use, look at `docker ps --all` before trying the same command again.

Process startup and application startup are separate, too. In Java's main thread, `SpringApplication.run` refreshes the Spring application context, which holds and wires the application's components. During `onRefresh()`, Boot creates the embedded Tomcat server but withholds its connectors, the components that accept network connections. After shared application components have been built, `WebServerStartStopLifecycle` starts the server during `finishRefresh()` and the port opens. Docker does not wait for that part of Spring startup.

When `curl` connects to host port `8081`, the published port sends the connection to the container's port `8080`. Tomcat accepts the connection and handles the request on a server thread. Spring MVC matches `GET /catalog` to the `catalog()` method, writes the returned string as the response body, and sends it back on the connection. No Docker CLI process has to stay open for this request to work.

Logs take a different path. Java writes console messages to standard output and standard error, the process streams used for normal and diagnostic output. The Engine captures those streams through a logging driver, the component that handles container log records. `docker logs` asks the Engine for records it can read; it does not search arbitrary files in the container. If an application writes only to a file, or the logging configuration does not support reading the records back, an empty `docker logs` result does not prove nothing happened.

### See It Yourself

Open one terminal and subscribe to container events for a new name:

```bash
docker events --filter type=container --filter container=catalog-trace
```

In another terminal, start a second instance without publishing a port:

```bash
docker run --detach --name catalog-trace catalog:dev
docker container inspect --format 'status={{.State.Status}} pid={{.State.Pid}}' catalog-trace
docker logs --tail 30 --timestamps catalog-trace
```

Watch for separate `create` and `start` events. Compare them with the Java startup records. Inspect's PID is from the Engine host's view, so it need not be `1` and, on Docker Desktop, is not a PID from your laptop's process list. There is no published laptop port for `catalog-trace`; port `8080` is used inside the container.

Stop and remove the trace instance, then press `Ctrl+C` in the events terminal to end the subscription:

```bash
docker stop catalog-trace
docker rm catalog-trace
```

**Key points**
- `docker run` creates a container and then starts its process.
- Docker's successful start result does not mean that Spring Boot has opened its port.
- Use Engine events for lifecycle changes and application logs for Java startup.

## Operate the Right Container

When the catalog stops answering, first establish whether you have a dead process, a startup delay, or a live process that cannot serve requests. Each calls for a different next step. Restarting immediately can make a failure harder to diagnose without fixing its cause.

```mermaid
flowchart LR
    N["Created"] -->|"start succeeds"| R["Running"]
    R -->|"stop or main process exits"| E["Exited"]
    E -->|"docker start"| R
    E -->|"docker rm"| D["Removed"]
```

1. A **Created** container has a saved configuration but no running application. A successful start moves it to **Running**.
2. A **Running** container moves to **Exited** when you stop it or its main process exits on its own. Its files in the writable layer remain.
3. `docker start` moves the same **Exited** container back to **Running**. It starts a fresh process with the saved configuration; it does not restore Java's in-memory state.
4. `docker rm` moves the **Exited** container to **Removed** by deleting the container record and its writable layer. The image is a separate object.

### Read State Before Changing It

`docker ps` lists running containers. Use `--all` when you suspect a failure; otherwise the container you need may disappear from the list just when you want to know what happened.

```bash
docker ps --all
docker container inspect \
  --format 'status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' catalog
docker logs --tail 50 catalog
```

For an exited container, check the exit code and the last log records together. The `oom` field reports whether Docker recorded an out-of-memory kill. A forced termination alone does not tell you the cause. Read the existing container's evidence before removing it or overwriting your understanding of what failed.

If the container is still running, `docker exec` starts an additional process inside it. This command checks which Java runtime the container can execute; it does not tell you whether the application thread handling your request is healthy.

```bash
docker exec catalog java -version
docker stats --no-stream catalog
```

`docker stats --no-stream` gives you a single resource usage snapshot, not a record of what happened during a traffic spike. A catalog that used all its available CPU for thirty seconds may look quiet by the time you check. Also, starting a second copy means running a second JVM, not just adding another label. On a busy machine, a preview instance or even an extra diagnostic process consumes resources the first instance could have used.

### Give Each Instance Its Own Host Port

With `catalog` still running on host port `8081`, this is the wrong way to start a preview:

```bash
docker run --detach --name catalog-conflict \
  --publish 127.0.0.1:8081:8080 catalog:dev # Wrong: catalog already owns host port 8081.
```

If `docker ps --all` shows `catalog-conflict` after the failure, remove that unused container with `docker rm catalog-conflict`. Do not stop the working catalog to make space for a preview that can use another host port.

```bash
docker run --detach --name catalog-preview \
  --publish 127.0.0.1:8082:8080 catalog:dev # Right: change the host port, not Java's port.
```

Both Java instances can listen on their own port `8080`. What they cannot both claim is the same address and port on the host. When you finish with the preview, stop it and release the name:

```bash
docker stop --timeout 30 catalog-preview
docker rm catalog-preview
```

`docker stop` sends the configured stop signal, normally `SIGTERM`, which asks the process to terminate. If the process is still running after the specified timeout, Docker sends `SIGKILL` to force it to exit. Giving the process time to stop is different from guaranteeing that every in-flight request finishes. On a live service, confirm what depends on the instance before stopping it.

**Key points**
- Use `docker ps --all` and `docker logs` before acting on an exited container.
- `docker exec` starts a separate process and needs the container to be running.
- Containers can reuse an internal port; they cannot claim the same host address and port.

## What Essential Docker Commands Are NOT

### Restarting Is Not an Image Update

A restart stops and starts the same container. To verify the difference, change the response in `src/main/java/com/example/catalog/CatalogApplication.java:18` to `return "catalog updated\n";`, then rebuild:

```bash
gradle bootJar
docker build --tag catalog:dev .
docker restart catalog # Wrong as an update: this restarts the original container.
```

```mermaid
flowchart LR
    A["Image A"] -->|"first run used it"| C["catalog container"]
    T["catalog:dev reference"] -->|"now selects"| B["Image B"]
    B -->|"new run uses it"| P["catalog-replacement container"]
```

1. The first run created the **catalog container** from **Image A**. Restarting **catalog container** still uses **Image A**.
2. After the rebuild, the **catalog:dev reference** selects **Image B**. Moving the tag does not change the existing container's image or its files.
3. A new run using that reference creates the **catalog-replacement container** from **Image B**. The replacement runs the new catalog code.

Start the replacement on a different host port so you can prove which version you are reaching without taking the original offline:

```bash
docker run --detach --name catalog-replacement \
  --publish 127.0.0.1:8082:8080 catalog:dev # Right: create a container from the rebuilt image.
```

After the replacement starts, compare the two responses:

```bash
curl --fail --show-error --silent http://127.0.0.1:8081/catalog
curl --fail --show-error --silent http://127.0.0.1:8082/catalog
```

The original still returns `catalog online`; the replacement returns `catalog updated`. Remove the replacement with `docker stop catalog-replacement` followed by `docker rm catalog-replacement`. Keep the original for the final cleanup.

### A Running Process Is Not a Readiness Check

Readiness means the application can serve the work you intend to send it. A container can be running while Java is still starting, while the wrong host port is published, or while requests are waiting too long for a response. A process listing cannot distinguish those cases.

```bash
docker ps # Wrong if this is your only check.
curl --fail --show-error --silent --max-time 3 \
  http://127.0.0.1:8081/catalog # Check the route through the same port a caller uses.
```

Here the three-second limit bounds how long the check waits. It is a choice for this local exercise, not a service target. If the check fails, inspect logs and confirm the port mapping before restarting. Under load, a timeout can mean a live server is too busy to answer promptly; it does not by itself mean the server process died.

### A Container's Filesystem Is Not a Backup

A file written inside a container normally goes into its writable layer unless the path points to separately mounted storage. Stopping and starting the container preserves that layer, which can make it feel permanent. Removing the container deletes the layer. Running a fresh container from the same image does not recover those writes.

You can copy a known file out of a container before removing it. For this lab, copy the JAR as a harmless example:

```bash
docker cp catalog:/app/catalog.jar ./catalog-from-container.jar
```

That works with a running or stopped container. It copies one file, not the application state. For data you cannot afford to lose, decide where it lives and how you will restore it before replacing containers. Copying files from a live database is not a substitute for the database's own backup procedure.

**Key points**
- Rebuild the image and create a new container to run new code.
- Check the real request path; `docker ps` only tells you about container state.
- Copy needed files out before removal; a writable layer is not a retention plan.

## Putting It All Together

Choose the command by asking which object you need to learn about or change. For a packaged build, look at the image. For a particular run, inspect the container. For the answer a caller receives, make a request. Those are three different checks, even on a laptop with one application.

```mermaid
flowchart TD
    B["Build image"] --> R["Run named container"]
    R --> Q["Check HTTP route"]
    Q -->|"Fails"| L["Inspect state and logs"]
    L -->|"After addressing cause"| Q
    Q -->|"Works and lab is done"| S["Stop and remove container"]
    S -->|"Optional"| I["Remove local image tag"]
```

1. **Build image** packages the selected JAR. **Run named container** gives that build an instance you can refer to in later commands.
2. After **Run named container**, **Check HTTP route** verifies the application through the published host port.
3. If **Check HTTP route** fails, **Inspect state and logs** to decide whether the problem is a failed start, a wrong port, or an application error.
4. After addressing the cause, return to **Check HTTP route**. Do not treat a successful restart as proof that the request now works.
5. When **Check HTTP route** works and the lab is done, **Stop and remove container** so the process, name, and writable layer no longer belong to this exercise.
6. After **Stop and remove container**, optionally **Remove local image tag**. This is a separate decision from removing a container.

If you followed the exercises in order, this cleans up the original container and removes the current local `catalog:dev` reference:

```bash
docker ps --all
docker stop --timeout 30 catalog
docker rm catalog
docker image rm catalog:dev
docker image ls
```

Skip `docker stop` if `catalog` is already exited. `docker image rm` operates on the connected Engine, not on a registry. Removing one tag does not promise to reclaim all the space: other images can share the same files, and the earlier untagged catalog image or build cache can still be present. Remove named objects deliberately rather than treating a broad cleanup as the answer to a failed run.

This command loop is useful for learning and for diagnosing one instance. Once a development setup needs the catalog, a database, and several shared settings, typing the same sequence from memory stops being a good way to reproduce it. Put that setup in a Compose file, which records the services and their settings. The distinctions you used here still apply: an image is not an instance, a started process is not a successful request, and deleting an instance is not deleting an image.

**Key points**
- Build the artifact, build the image, start a named container, then verify HTTP.
- On failure, read the container's state and logs before changing it.
- Stop and remove containers deliberately; remove image references separately.
