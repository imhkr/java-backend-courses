# Writing a Dockerfile

Your Spring Boot service runs on your laptop. You send a teammate `catalog-0.0.1-SNAPSHOT.jar`, and their first question is which Java version to install. Their second is why the service listens on port 8080 but cannot be reached from their browser. The JAR contains the application, but it does not specify the environment or the command that starts it.

You already have a repeatable way to build the JAR with Maven. What you need now is a repeatable way to package it with a Java 25 runtime, put it at a known path, and start it without relying on a shell script someone has to remember to run.

A Docker image gives you that package: filesystem contents plus settings such as the default startup command. A container is a running or stopped instance of an image, with its own writable filesystem layer. You build the image once, then run separate containers from it without changing the image.

The question for this lesson is what belongs in the build recipe and what belongs in the command that runs the container. The location of the JAR is a build decision. The host port is a run decision. Putting each decision in the right place lets two teammates run the same image on different ports without rebuilding it.

**A Dockerfile is a text recipe that tells Docker how to assemble an image’s filesystem and set its default runtime configuration.**

## Start With the Image You Need

For the catalog service, start with three requirements: run on Java 25, launch `/app/app.jar`, and declare that the application expects traffic on container port 8080. Maven already produces the executable JAR, so the Dockerfile does not need Maven, the repository’s source code, or a Java compiler. Keeping compilation outside this image makes the boundary easy to see: Maven builds the application; Docker packages it.

A *base image* supplies the starting filesystem and image settings. Choose a Java runtime image rather than a full development kit when the application only needs to run precompiled code. This choice limits what you ship. It also means you cannot assume developer tools such as `javac` are available when you open a shell in the container.

```mermaid
flowchart LR
    A["Maven build"] --> B["Executable JAR"]
    B --> D["Docker build"]
    C["Java 25 base image"] --> D
    D --> E["Catalog image"]
    E --> F["Catalog container"]
```

1. **Maven build** compiles and packages the application into **Executable JAR**, including the runtime dependencies that Spring Boot needs.
2. **Executable JAR** goes to **Docker build** as a file to copy, not as a command to run.
3. **Java 25 base image** gives **Docker build** an existing filesystem with a Java runtime.
4. **Docker build** produces **Catalog image** by adding the JAR and recording settings such as the startup command.
5. **Catalog image** becomes the starting point for **Catalog container**. Java runs here, not while Docker is assembling the image.

### Give the image something observable to run

In a Spring Boot 4.2.0 Maven project named `catalog`, use `spring-boot-starter-webmvc` and configure the Spring Boot Maven plugin to produce an executable JAR. For the commands below, assume the project version is `0.0.1-SNAPSHOT` and Maven uses its default artifact filename.

Put this application in `src/main/java/com/example/catalog/CatalogApplication.java`:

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
        return "catalog is ready";
    }
}
```

In `src/main/resources/application.yml`, make the application's port explicit:

```yaml
server:
  port: 8080
```

Build the JAR from the project root using Maven and a Java 25 JDK:

```bash
mvn clean package
test -f target/catalog-0.0.1-SNAPSHOT.jar
```

The `test` command checks the path that the Dockerfile will use. It does not prove that the file is executable as a Spring Boot JAR. If `java -jar` reports that the manifest has no main attribute, check the Maven packaging configuration rather than changing Docker’s startup command.

This workflow is useful when a build pipeline already tests and publishes JARs. Its cost is that Docker trusts the file you give it. It cannot tell whether the JAR is stale or whether it came from the revision you intended to package. In a pipeline, pass the artifact from the build that tested it rather than picking up whatever is sitting in `target/`.

**Key points**
- Build the application with Maven; assemble its runtime image with Docker.
- Choose the base image for what the application needs at runtime.
- A Docker build that copies a JAR cannot prove that the JAR is current or executable.

## Write the Recipe and Run It

Create `Dockerfile` in the project root. Each instruction either selects a starting image, changes the filesystem, or sets information Docker will use later.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/catalog-0.0.1-SNAPSHOT.jar /app/app.jar
EXPOSE 8080
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

`FROM` starts from the named Java 25 runtime image. The portion after the colon, `25-jre`, is a *tag*: a name that the publisher can move to a new image. It is useful during development. It is not a promise that two builds a month apart will start with identical bytes.

`WORKDIR` sets the working directory to `/app` and creates it if needed. The setting applies to subsequent instructions that use a working directory and becomes the container’s default working directory. `COPY` takes one known artifact and gives it a stable name inside the image. Maven can version the file on the host without forcing the runtime command to include that version.

`EXPOSE` records the intended container port in the image configuration. It does not start a listener and does not create a route from the host. The application creates the listener; you choose whether to publish that port when you run the container.

`ENTRYPOINT` specifies the executable and its initial arguments. This version uses *exec form*, the JSON array syntax. Docker passes the three elements separately and does not put a shell in front of Java. The executable is `java`, its first argument is `-jar`, and its second argument is `/app/app.jar`.

### Decide what the builder can see

The *build context* is the set of files a build can access as its local input. In `docker build ... .`, the last `.` selects the current directory as that context. `COPY` looks for its source relative to the context root, not relative to the Dockerfile or to the image’s `WORKDIR`.

For a build that only needs the packaged JAR, create this `.dockerignore` in the context root:

```dockerignore
**
!target/
target/**
!target/catalog-0.0.1-SNAPSHOT.jar
```

The first pattern excludes files and directories. The second re-includes `target/`, the third excludes its contents again, and the last re-includes only the named JAR. Docker handles the Dockerfile and `.dockerignore` as build inputs even when excluded from files you can copy. This is a narrow allowlist: a new build input must be added deliberately. If you change Maven’s output filename, update both `COPY` and `.dockerignore`.

```mermaid
flowchart LR
    A["Project directory"] --> B["Context filter"]
    B --> C["Selected JAR"]
    C --> D["Docker build"]
    D --> E["catalog:dev"]
    E -->|docker run| H["Running catalog container"]
    H -->|Java listens on| F["Container port 8080"]
    G["Host port 8081"] -->|docker run -p forwards connections to| F
```

1. **Project directory** supplies the local context because the build command ends with `.`.
2. **Context filter** applies `.dockerignore` so the recipe cannot copy excluded repository files.
3. **Selected JAR** is the one application artifact that remains available to `COPY`.
4. **Docker build** reads the recipe, copies that artifact onto the runtime filesystem, and records the startup settings.
5. **catalog:dev** is the resulting image under a local name and tag selected by `-t`.
6. **Container port 8080** is where the Java application listens after you start a container from **catalog:dev**.
7. **Host port 8081** is the browser or `curl` destination. Docker forwards connections on that published port to **Container port 8080**.

Build and run from the project root:

```bash
docker build -t catalog:dev .
docker run --rm --name catalog -p 127.0.0.1:8081:8080 catalog:dev
```

In a second terminal, once Spring Boot reports that the application has started:

```bash
curl --fail --show-error http://127.0.0.1:8081/catalog
```

The response body is `catalog is ready`. In the port mapping, `127.0.0.1` binds the published host port to the loopback address, `8081` is the host port, and `8080` is the container port. The mapping does not rewrite `application.yml`. Use `docker stop catalog` to stop the container; `--rm` removes it after it exits, not the image it came from.

**Key points**
- `COPY` sources are relative to the build context; `WORKDIR` is inside the image.
- Use `.dockerignore` to make the build’s local inputs intentional.
- `EXPOSE` describes the container port; `docker run -p` publishes it.

## Under the Hood

The Dockerfile is not a shell script executed from top to bottom on your laptop. It describes a filesystem and configuration that the builder must produce. A `COPY` instruction can change files without starting an application process; an `ENTRYPOINT` instruction can change the result without adding any application files. Knowing which kind of change you made tells you where to look when something breaks.

### Build time: turn instructions into an image

On a standard Docker Engine build using BuildKit, the `docker build` command submits the build. BuildKit is the build engine; the *Dockerfile frontend* is the component that translates Dockerfile syntax into operations the engine can solve. That division matters: it is the frontend that knows what `COPY` means in a Dockerfile, while the BuildKit solver knows how to satisfy its inputs and reuse eligible results.

```mermaid
sequenceDiagram
    participant CLI as Build client
    participant BK as BuildKit
    participant Front as Dockerfile frontend
    participant Solve as Filesystem solver
    participant Src as Base image resolver and source
    participant Out as Exporter
    CLI->>BK: Request build and make local inputs available
    BK->>Front: Invoke Dockerfile frontend
    Front->>Src: Resolve FROM metadata for the target platform via BuildKit
    Src-->>Front: Return base image metadata
    Front->>Solve: Submit filesystem build graph
    Solve->>Src: Obtain base filesystem inputs as needed
    Src-->>Solve: Supply base filesystem inputs
    Solve->>Solve: Evaluate or reuse workdir and copy results
    Solve-->>Front: Return filesystem result reference
    Front-->>BK: Return filesystem reference and image configuration
    BK->>Out: Export filesystem and image configuration
    Out-->>BK: Return export result
    BK-->>CLI: Report build result
```

1. **Build client** requests the build through **BuildKit** and makes local inputs available through the build session. The needed files can be transferred without packaging a complete copy of the repository.
2. **BuildKit** invokes the **Dockerfile frontend**. For this `FROM`, the frontend resolves the base image metadata for the target platform before submitting the filesystem graph.
3. **Dockerfile frontend** submits the graph to the **Filesystem solver**. The graph records the operations and their dependencies, including the filesystem state the copy starts from and the local input that supplies the JAR.
4. **Filesystem solver** uses the **Base image resolver and source** to obtain the base filesystem inputs as needed. Available local content can be reused rather than downloaded again.
5. **Filesystem solver** produces or reuses the filesystem result for `WORKDIR` and `COPY`. The final state must contain `/app/app.jar`; neither operation launches Java.
6. **Dockerfile frontend** returns the solved filesystem reference with the image configuration, including the working directory, exposed port, and entrypoint. **BuildKit** passes both to the **Exporter**.
7. **Exporter** makes the image available under the requested local tag with the default Docker builder. **BuildKit** reports the result to **Build client**.

The graph representation BuildKit uses is called *Low-Level Build*, or LLB. A filesystem operation depends on the state it starts with and on its input files. The solver can reuse a matching cached result rather than repeating the operation. That's why changing the JAR can change the copy result without requiring a fresh download of the Java runtime. It is also why a cached step does not mean Docker ignored your recipe: it means the builder had a result it could reuse for those inputs.

An image records its filesystem as an ordered set of *layers*. A layer represents filesystem changes, such as added or removed paths. The image manifest describes the image’s configuration and layers; the configuration holds values such as the argument array for `ENTRYPOINT`. A setting like `EXPOSE` does not need to add a filesystem layer. It changes information about the image, not files under `/app`.

That distinction explains two common observations. Changing only the entrypoint can produce a different image without copying a different JAR. Conversely, removing a file in a later instruction can make it disappear from the final filesystem view without removing its bytes from an earlier layer. A layer is part of the recorded build result, not just a view of the final directory.

### Run time: start the process described by the image

When you run `docker run`, the CLI asks the Docker Engine daemon to create and start a container. The daemon combines the image defaults with the options you supplied. For example, `-p` contributes a port mapping, while the image contributes the entrypoint and working directory. On Docker Desktop, the Linux container runs in a Linux environment managed by Docker Desktop; it is not a Java process launched directly by your macOS or Windows shell.

For this Linux container, the Engine uses `containerd` to manage the container task and an Open Container Initiative (OCI) runtime such as `runc` to set up the environment and start the process. The runtime configuration describes the process arguments and working directory. It also describes isolation settings, including *namespaces*, which give processes separate views of resources such as process IDs and the filesystem.

The container sees the image’s filesystem plus a writable layer for changes made while it runs. With the exec-form entrypoint and no `--init` wrapper, Java is the initial process in its process namespace, with process ID 1, often written *PID 1*. If Java exits, the container stops. The Dockerfile does not create a supervisor to keep it alive.

Java then reads the JAR, Spring Boot initializes the application, and the embedded web server starts listening. Only then can the service answer the request on port 8080. The fact that Docker has started the container process does not mean that the HTTP endpoint is ready. Under CPU contention or during a slow startup, the gap between those two events is easier to notice.

### See It Yourself

Use plain build progress and inspect the resulting image settings. These commands do not depend on the exact wording or layout of the builder’s progress output.

```bash
docker build --progress=plain -t catalog:dev .
docker image inspect catalog:dev --format '{{json .Config.Entrypoint}}'
docker image inspect catalog:dev --format '{{json .Config.ExposedPorts}}'
docker image inspect catalog:dev --format '{{.Config.WorkingDir}}'
docker image history catalog:dev
```

The first inspection shows the executable and argument array; the next two show the recorded port and working directory. Run the same build twice without changing the inputs and look for reused steps in the progress. `docker image history` shows how the image was assembled; it is not a log of anything the running application did.

With the container running, compare the image’s port declaration with the actual publication:

```bash
docker port catalog 8080/tcp
docker logs catalog
```

`docker port` shows the host binding chosen when the container was created. `docker logs` shows application output from the running process, including its startup messages. If the binding exists but the request fails, use the logs to distinguish a process that is still starting from one that cannot start at all.

**Key points**
- The Dockerfile frontend describes operations; the BuildKit solver produces or reuses their results.
- Filesystem layers and image configuration are separate parts of an image.
- Docker starts Java at container runtime. Tomcat opens its port during `finishRefresh()`, after eager singleton initialization and before Boot invokes any `ApplicationRunner` or `CommandLineRunner` beans.

## Make Production Behavior Explicit

A locally successful `curl` proves that the artifact can start and answer a request. It does not tell you whether the service stops cleanly, what privileges it runs with, or whether tomorrow’s build starts from the same base image. These are separate decisions, and the Dockerfile makes some of them easy to review.

### Give Java the stop signal

Consider this replacement for the exec-form line:

```dockerfile
ENTRYPOINT java -jar /app/app.jar
```

This is *shell form*. With the default shell on a Linux image, Docker runs the command through `/bin/sh -c`. The shell may remain as PID 1, with Java as a child process. Do not depend on the shell optimizing itself away or forwarding the stop signal to Java.

```dockerfile
ENTRYPOINT ["java", "-jar", "/app/app.jar"] # Do not append this comment in the Dockerfile.
```

Dockerfile comments belong on their own lines. Write the actual instruction like this:

```dockerfile
# Start Java directly so it receives the container stop signal.
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

```mermaid
flowchart TD
    A["Docker stop"] --> B["Signal to PID 1"]
    B --> C["Shell is PID 1"]
    B --> D["Java is PID 1"]
    C --> E["Java might miss signal"]
    D --> F["Java can shut down"]
    E --> G["Force kill if still running"]
    F --> G
```

1. **Docker stop** begins shutdown using the configured stop signal, normally `SIGTERM`.
2. **Signal to PID 1** means the signal goes to the container’s main process. It is not automatically broadcast to every child process.
3. **Shell is PID 1** describes the case where shell form leaves a shell as the main process. Unless it forwards the signal, **Java might miss signal** and never start its normal shutdown work.
4. **Java is PID 1** describes this lesson’s exec-form setup. **Java can shut down** because the JVM receives the signal and Spring can run its shutdown work.
5. **Force kill if still running** is conditional on the stop timeout expiring. Either branch can reach it: the shell may not pass on the signal, or Java may receive it but take too long to exit.

To observe shutdown of the running application, start a container without `--rm` so you can read its logs after stopping it:

```bash
docker run -d --name catalog-stop catalog:dev
```

Check `docker logs catalog-stop` until Spring Boot reports that it has started. Then stop the container and read the shutdown logs:

```bash
docker stop -t 30 catalog-stop
docker logs catalog-stop
docker rm catalog-stop
```

A 30-second stop timeout gives the process up to 30 seconds after the signal; it does not make Docker wait the full time if Java exits sooner. In production, a short timeout can cut off requests when the service is busy even when the signal reaches Java correctly. Check shutdown with requests in flight. Exec form solves signal delivery to the main process, not request draining or the time your handlers take to finish.

### Set a runtime identity that can only do what it needs

A *user ID*, or UID, identifies a user inside the container. A *group ID*, or GID, identifies a group. The `USER` instruction sets the default identity for later build commands that run processes and for the container’s startup command. This application only reads the JAR and listens on port 8080, so it does not need to run as root.

For this example, use the following complete Dockerfile as the non-root variant:

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY --chmod=0444 target/catalog-0.0.1-SNAPSHOT.jar /app/app.jar
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

Mode `0444` permits reading the JAR without permitting changes to it. Keeping the JAR root-owned also avoids giving the application ownership it does not need. `USER 10001:10001` selects a numeric identity without relying on an account name defined in the base image.

Do not assume that every application works under an arbitrary numeric identity. A library may need a writable temporary directory or a tool may expect an account entry or a usable home directory. If a feature writes files, give it an explicit writable location and test that feature with the final identity. Do not make `/app` writable just to fix a failure in report generation or a temporary-file path. Also note that `USER` is a default: a runtime operator with permission to override it can choose another identity.

### Control what can change between builds

For a release, decide whether to pin the base image by *digest*, a content identifier you attach to the image reference with `@sha256:…`. A tag can be moved by the publisher; a digest identifies fixed content. You can inspect the registry reference before selecting a digest:

```bash
docker buildx imagetools inspect eclipse-temurin:25-jre
```

For a release that builds for multiple platforms, use the digest for the image index when you intend to select platform-specific images from that index. An *image index* lists the images available for different platforms. Pinning a single platform image instead restricts that base reference to that platform.

Pinning is a tradeoff, not a security update mechanism. It prevents the base from changing unexpectedly, but it also prevents you from picking up a fix merely because the publisher moved a tag. Review and update the pinned reference deliberately, then rerun the build and tests. A pinned base is still only one input: you must know which JAR went into the image too.

**Key points**
- Exec-form `ENTRYPOINT` lets Java receive the stop signal directly.
- Run with a non-root identity and grant write access only where the application needs it.
- A pinned digest prevents surprise base-image changes; it does not apply updates for you.

## What a Dockerfile Is NOT

The hardest mistakes to diagnose are often valid instructions that do something other than what you expected. Use the following distinctions when a build succeeds but the resulting container misbehaves.

```mermaid
flowchart TD
    A["Dockerfile"] --> B["RUN executes a build-time command"]
    A --> C["EXPOSE records a container port"]
    A --> D["COPY adds image files"]
    A --> E["ENTRYPOINT records the startup command"]
    H["docker run -p"] --> F["Publishes a port for this container"]
    D --> G["Copied credentials can persist in layers"]
```

1. **Dockerfile** defines build operations and image settings. The separate **docker run -p** branch shows a decision made when creating a container.
2. **RUN** executes a command during image assembly. **ENTRYPOINT** records the startup command; Docker invokes that command when the container starts.
3. **EXPOSE** records a container port in image configuration. **docker run -p** publishes the port specified by the operator, whether or not the image declares it.
4. **COPY** adds files that can persist in exported layers. A later deletion does not remove credentials from the earlier layer that added them.

### Not a startup script

`RUN` executes a command while building. Use it when the command produces a filesystem change that belongs in the image. Do not use it to start the service you want to run after deployment.

```dockerfile
# Wrong: starts the HTTP service during the image build.
RUN java -jar /app/app.jar
```

A healthy server normally stays running, so this instruction can leave the build waiting for the process to exit. If the server exits successfully, the server process still does not become part of the image. Replace the instruction with:

```dockerfile
# Right: record the command to run when the container starts.
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

Use `CMD` for default arguments when you want callers to be able to replace them. With the exec-form entrypoint from this lesson, arguments after the image name replace any image `CMD` and are appended to the entrypoint. For example, this passes a Spring Boot command-line property to the application and publishes the matching port:

```bash
docker run --rm -p 127.0.0.1:8081:9090 catalog:dev --server.port=9090
```

The string `--server.port=9090` is an argument to the application; the earlier `-p` is an option to Docker. Their position relative to `catalog:dev` makes the difference.

### Not a firewall or a readiness check

`EXPOSE 8080` does not let clients through a firewall and does not prove anyone is listening. Publishing `8081:8080` for an application configured to listen on 9090 is also syntactically valid. Docker can set up the mapping, but the mapping points to the wrong container port.

```bash
# Wrong for an application configured with server.port=9090.
docker run --rm -p 127.0.0.1:8081:8080 catalog:dev --server.port=9090

# Right: forward to the port the application actually listens on.
docker run --rm -p 127.0.0.1:8081:9090 catalog:dev --server.port=9090
```

Run the alternatives separately; they both request host port 8081. If you are debugging a deployment, check three things independently: whether the process is alive, which port it listens on, and whether a request succeeds from the client’s location. A good value for one does not prove the other two.

### Not a safe place to stash credentials

An image can be pushed to a registry and downloaded by other people and systems. Anyone who can read its filesystem layers can inspect files that existed in earlier layers. Removing a file later is not a way to revoke access to bytes already recorded.

```dockerfile
# Wrong: deleting the file later does not erase its earlier layer.
COPY maven-settings.xml /tmp/maven-settings.xml
RUN rm /tmp/maven-settings.xml
```

That example assumes a broader context than this lesson’s allowlist. Here, the right fix is to keep Maven credentials outside the image build entirely: Maven runs before Docker, `.dockerignore` allows the JAR, and `COPY` names only that JAR. The same rule applies to the contents of the JAR. If you package a credential in `application.yml`, the narrow copy will faithfully ship it. Supply secrets at runtime through your deployment environment rather than baking them into either artifact.

**Key points**
- `RUN` executes during the build; `ENTRYPOINT` is invoked when the container starts.
- Match the published container port to the application’s actual listening port.
- Keep credentials out of build inputs and packaged artifacts; deleting them later is not enough.

## Putting It All Together

The image contract for the catalog service is small: a Java 25 runtime, a readable JAR at `/app/app.jar`, and an explicit startup command. The run contract is separate: which host port to bind, which runtime settings to pass, and how much time to allow for shutdown. You can review or test either contract without having to guess where the other one was defined.

```mermaid
flowchart LR
    A["Package JAR"] --> B["Build catalog image"]
    B --> C["Inspect image config"]
    C --> D["Run catalog container"]
    D --> E["Request catalog endpoint"]
    E --> F["Stop and review logs"]
```

1. **Package JAR** runs Maven and produces the application artifact you intend to ship.
2. **Build catalog image** copies that artifact into the Java runtime image, using the allowlisted context.
3. **Inspect image config** checks the startup command, working directory, port declaration, and default user before a process is started.
4. **Run catalog container** starts Java with the image defaults and publishes the chosen host port.
5. **Request catalog endpoint** tests the running application from the host rather than inferring readiness from the image settings.
6. **Stop and review logs** checks how the application exits and gives you a place to investigate shutdown delays.

Run this final pass with the non-root Dockerfile and the same `.dockerignore`. Run `curl` after the logs show that the web server has started.

```bash
mvn clean package
docker build -t catalog:dev .
docker image inspect catalog:dev --format 'user={{.Config.User}} entrypoint={{json .Config.Entrypoint}} workdir={{.Config.WorkingDir}} exposed={{json .Config.ExposedPorts}}'
docker run -d --name catalog-check -p 127.0.0.1:8081:8080 catalog:dev
docker logs catalog-check
curl --fail --show-error http://127.0.0.1:8081/catalog
docker stop -t 30 catalog-check
docker logs catalog-check
docker rm catalog-check
```

Use the failure point to narrow your next check. A failing `COPY` points to the artifact path, the context, or the filter. A container that exits before Spring Boot starts points to the startup command, the runtime, or the JAR. A running container without a reachable endpoint points to the application’s startup state, listener, or port mapping. Work through those boundaries before changing the recipe.

**Key points**
- Keep the Dockerfile focused on the runtime artifact and image defaults.
- Verify the image configuration, the HTTP request, and shutdown as separate checks.
- Diagnose failures at the boundary where they occur: packaging, image assembly, or container runtime.
