# Containerising a Spring Boot Application

The orders API works on your laptop. You run `mvn spring-boot:run`, call `/orders/42`, and get a JSON response. On the release machine, the same checkout fails: Maven is running on an older Java version. The service is fine; the instructions for running it depend on the machine.

You try copying the compiled JAR instead. That removes Maven from the release machine, but someone still has to install the right Java runtime and agree on the startup command. The JAR packages the application; it does not package the environment that runs it.

You move those decisions into a `Dockerfile`, a text file that describes how to build an image. An image is a versioned artifact containing a filesystem and startup settings. Your build machine now compiles the API, and the resulting image carries the executable JAR, Java 25, and the command to start it.

On the release machine, Docker starts a container, a running instance of that image. The same image also runs on your laptop. You can publish different ports on the two machines without rebuilding, because the port Docker exposes on the host is a runtime choice.

**Containerising a Spring Boot application means packaging its executable JAR and Java runtime into an image with an explicit startup command, while keeping environment-specific settings outside the image.**

## Decide What Belongs in the Image

Start with a question you can test: can a machine that has Docker, but neither Java nor Maven installed on the host, build and run the orders API? A second question is just as important: after the build, can the running API do its job without carrying the compiler, source tree, and Maven dependency cache?

Use a multi-stage build to separate those jobs. A stage starts from a base image, which supplies the initial filesystem and tooling for that stage. The build stage starts from a Java Development Kit (JDK), which includes the compiler and runtime. The runtime stage starts from a Java Runtime Environment (JRE) and receives only the executable JAR from the build stage.

```mermaid
flowchart LR
    A["Source and Maven descriptor"] --> B["Build stage"]
    B --> C["Executable Boot JAR"]
    C --> D["Runtime image"]
    E["Java 25 runtime base"] --> D
    D --> F["Orders container"]
```
1. **Source and Maven descriptor** enter the **Build stage**. The Java sources define the API; the Maven descriptor, `pom.xml`, defines what to compile and which dependencies to resolve.
2. The **Build stage** produces the **Executable Boot JAR**. It compiles the code and packages it with the libraries and launcher needed by `java -jar`.
3. The **Executable Boot JAR** enters the **Runtime image**. Copying this one artifact leaves the build tools, source files, and Maven cache out of the final filesystem.
4. The **Java 25 runtime base** supplies Java and the underlying system files to the **Runtime image**. The Dockerfile adds a working directory, a user, and a startup command.
5. Docker starts an **Orders container** from the **Runtime image**. It uses the image’s startup settings unless you override them and applies runtime choices such as port publishing.

For this lesson, an order lookup returns fixed data. That gives you an actual HTTP request to verify without asking you to configure a database. A production orders API would keep its durable data in a database or other external store. Replacing a container should replace the application process, not the order history.

Put defaults that travel with the application in the image. Keep credentials, host port mappings, and environment-specific service addresses out of it. That lets you build once and promote the same artifact from testing to production. If you rebuild for each environment, you no longer know that production is running the artifact you tested.

**Key points**
- The Boot JAR packages the application; the image also supplies its Java runtime and startup command.
- The build stage needs a compiler and Maven; the running service does not.
- Build one artifact and supply environment-specific settings when it runs.

## Build and Run the Orders API

Create `src/main/java/com/example/orders/OrdersApplication.java`. The application exposes one lookup: order `42` exists and has the status `PAID`. The controller handles HTTP, while the service supplies the order. Constructor injection makes that dependency explicit: Spring creates the service and passes it into the controller’s constructor.

```java
package com.example.orders;

import java.util.Optional;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Service;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}

@RestController
class OrderController {

    private final OrderLookup orderLookup;

    OrderController(OrderLookup orderLookup) {
        this.orderLookup = orderLookup;
    }

    @GetMapping("/orders/{id}")
    ResponseEntity<OrderView> findOrder(@PathVariable("id") long id) {
        return ResponseEntity.of(orderLookup.findById(id));
    }
}

@Service
class OrderLookup {

    Optional<OrderView> findById(long id) {
        return id == 42
                ? Optional.of(new OrderView(42, "PAID"))
                : Optional.empty();
    }
}

record OrderView(long id, String status) {}
```

At the project root, create `pom.xml`. The Spring Boot Maven plugin repackages Maven’s ordinary JAR as an executable Boot JAR. The fixed `finalName` is a contract between Maven and the Dockerfile: the file to copy is always `target/orders.jar`, even if the project version changes.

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
            </plugin>
        </plugins>
    </build>
</project>
```

In `src/main/resources/application.yml`, set the port on which the application listens **inside** the container. Spring Boot can override `server.port` with the `SERVER_PORT` environment variable. You usually do not need that override: changing the published host port does not require changing the application port.

```yaml
server:
  port: 8080
```

The build context is the set of files Docker makes available to the builder. With `docker build ... .`, the final dot selects the project directory. Create `.dockerignore` to keep unrelated files, host build artifacts, and local environment files out of that context. This list is not a secret scanner; do not store credentials in `src` or `pom.xml` and expect ignore rules to save you.

```text
.git
.idea
target
.env
.env.*
```

Create `Dockerfile` at the project root. Use a Java 25 JDK base to run Maven and a Java 25 JRE base to run the application. This example uses an Ubuntu-based runtime image, so it can create the runtime account using `groupadd` and `useradd`.

```dockerfile
# syntax=docker/dockerfile:1
FROM maven:3.9-eclipse-temurin-25 AS build
WORKDIR /workspace

COPY pom.xml .
COPY src/ src/
RUN --mount=type=cache,target=/root/.m2/repository \
    mvn -B package

FROM eclipse-temurin:25-jre-noble AS runtime

RUN groupadd --gid 10001 orders \
    && useradd --uid 10001 --gid 10001 --no-create-home orders

WORKDIR /app
COPY --from=build /workspace/target/orders.jar /app/orders.jar

USER 10001:10001
EXPOSE 8080
# Exec form starts Java directly rather than through a shell.
ENTRYPOINT ["java", "-jar", "/app/orders.jar"]
```

The `RUN --mount=type=cache` instruction gives Maven a reusable directory for downloaded dependencies on the builder. When a source edit makes Maven run again, that directory can still contain prior downloads. A fresh builder can start with an empty cache and download what it needs. The cache is an optimization, not an input you should rely on to build the application.

The JAR is readable by the runtime user but does not need to be writable by it. Setting `USER` after creating the account makes Java run without root privileges by default. `EXPOSE 8080` documents the image’s intended port; it does not publish that port on the host.

```mermaid
flowchart LR
    A["Project directory"] -->|"docker build"| B["orders-api:1.0.0"]
    B -->|"docker run"| C["orders-api container"]
    D["Host port 18080"] -->|"Published mapping"| E["Container port 8080"]
    E --> C
```
1. **Project directory** becomes the build context when you run `docker build`. The `Dockerfile` tells the builder how to turn it into the image tagged **orders-api:1.0.0**.
2. `docker run` starts the **orders-api container** from **orders-api:1.0.0**. A tag is a convenient name for selecting an image, not a guarantee that the name always points to the same content.
3. **Host port 18080** forwards through the **Published mapping** to **Container port 8080**. The mapping is created by `--publish`, not by `EXPOSE`.
4. **Container port 8080** reaches the **orders-api container**, where the embedded Tomcat HTTP server listens and passes requests to Spring MVC.

Run these commands from the project root. Binding the published port to `127.0.0.1` limits access to the host itself. Detached mode, `--detach`, returns control to your terminal while the application starts.

```bash
docker build --tag orders-api:1.0.0 .
docker run --detach --name orders-api \
  --publish 127.0.0.1:18080:8080 \
  orders-api:1.0.0

docker logs --follow orders-api
```

Once the startup logs show that Tomcat has started, press Ctrl+C to stop following the logs. That ends the log command, not the detached container. Then check both the successful lookup and the missing-order path:

```bash
curl --fail --silent --show-error http://127.0.0.1:18080/orders/42
curl --silent --output /dev/null --write-out '%{http_code}\n' \
  http://127.0.0.1:18080/orders/99
```

The first request returns a JSON object with `id` equal to `42` and `status` equal to `"PAID"`. The second reports HTTP `404`: the empty `Optional` becomes a not-found response. This checks more than whether a process started. The request crossed the published port, reached the controller, called the injected service, and returned a response.

**Key points**
- Package with the Spring Boot Maven plugin and copy one predictably named JAR.
- Set an unprivileged runtime user and use the JSON-array form of `ENTRYPOINT`.
- Read `127.0.0.1:18080:8080` as host address, host port, then container port.

## Under the Hood

Two separate operations make this example work. `docker build` turns the project into an image. `docker run` starts a new process using that image. Startup failures are much easier to place once you know which operation built the thing that failed.

### From Maven Package to Image

Docker Engine uses BuildKit as its builder for this build. BuildKit turns the Dockerfile into a dependency graph: the Maven command depends on the build base and the copied project files; the final copy depends on Maven producing `orders.jar`. Instructions that do not depend on one another can proceed independently. What matters is the dependency between steps, not whether their progress messages appear consecutively.

During `mvn -B package`, Maven compiles the Java sources and packages them. The Spring Boot Maven plugin’s `repackage` goal then writes the executable archive. Its manifest, the metadata inside the JAR that Java reads at launch, names `org.springframework.boot.loader.launch.JarLauncher` as the main class and `com.example.orders.OrdersApplication` as the application’s start class. Application classes go under `BOOT-INF/classes`; dependency JARs go under `BOOT-INF/lib`.

BuildKit takes `/workspace/target/orders.jar` from the build stage and copies it into the runtime stage. An image layer is a filesystem change recorded as part of the image. The final image includes the runtime base layers and changes made in the runtime stage, such as the new account and the copied JAR. The Maven build stage is not an ancestor of the runtime stage; sharing a Dockerfile does not make them share a filesystem.

The Maven cache mount and the build-step cache solve different problems. If relevant inputs are unchanged, BuildKit can reuse the result of a step and skip Maven entirely. If you change a controller, the source copy has a different cache key and Maven runs if no matching package-step result is cached. The cache mount can still save Maven from downloading every dependency again. A mounted cache directory is not bundled into the resulting image layer.

### From Entrypoint to Listening Socket

The entrypoint is the program and arguments Docker uses to start the container. The JSON array passes arguments directly rather than asking a shell to interpret a string. Docker starts `java` as the container’s main process, process ID 1 inside the container, using the configured working directory and user.

```mermaid
sequenceDiagram
    participant Engine as Docker
    participant JVM as Java
    participant Loader as JarLauncher
    participant App as OrdersApplication
    participant Boot as Spring Boot
    participant Server as Tomcat
    Engine->>JVM: Start java -jar
    JVM->>Loader: Invoke JarLauncher.main
    Loader->>App: Invoke OrdersApplication.main
    App->>Boot: Call SpringApplication.run
    Boot->>Server: Create Tomcat in onRefresh without listening
    Boot->>Boot: Initialize remaining eager singletons
    Boot->>Server: Start web server via lifecycle in finishRefresh
```
1. **Docker** starts **Java** with `-jar /app/orders.jar`. The image supplies the executable and the JAR; the container supplies the process environment.
2. **Java** reads the JAR manifest and invokes **JarLauncher**. The manifest points Java to the Boot launcher because the dependency JARs are nested inside the archive.
3. **JarLauncher** makes the application classes and nested dependencies visible to an application class loader, then calls the application’s `main`. That method starts **Spring Boot**.
4. **Spring Boot** creates **Tomcat** during context refresh. At this stage the server exists, but its application connector is not listening for requests.
5. The servlet application context initializes its remaining eager singletons, including `OrderLookup` and `OrderController`. The lookup service is injected into the controller before the application socket opens.
6. **Spring Boot** starts the **Tomcat** connectors after singleton initialization. Tomcat can now accept connections at the application port, which Docker’s published mapping forwards to.

The class loader is the JVM component that locates and defines classes. `JarLauncher` uses a Boot class loader that understands the nested archive layout. Without that arrangement, pointing the ordinary Java class path at the outer JAR would not automatically put every archive under `BOOT-INF/lib` on the class path. You get one file to deploy without unpacking and maintaining a separate directory of dependency JARs.

`SpringApplication.run` prepares the environment, including settings from `application.yml` and environment variables, and refreshes the servlet application context. The context is the Spring object that owns bean definitions and manages the objects created from them. Here it is an `AnnotationConfigServletWebServerApplicationContext`, with a `DefaultListableBeanFactory` available before bean creation starts. The factory holds recipes for creating beans and stores instances for singleton beans, which are shared within the context.

During `onRefresh()`, Boot uses `TomcatServletWebServerFactory` to create the embedded server. Boot removes the application connectors at this stage so the port does not open while the remaining singleton beans are still being created. During `finishRefresh()`, `WebServerStartStopLifecycle` starts the web server, and the connectors are brought into service. If creating `OrderLookup` failed, for example, you would investigate Spring startup rather than hunt for a route mismatch in an HTTP request that never reached the application.

The launching thread drives the application context refresh, but components such as embedded Tomcat can use other threads during startup. Once the HTTP connector is listening, Tomcat accepts connections and dispatches requests on request-processing threads. Spring MVC’s `DispatcherServlet` uses mappings prepared at startup to select `OrderController.findOrder`. The controller calls its already-created `OrderLookup`; it does not create a new service for each request. That shared service is safe here because it has no mutable request state. Spring MVC converts the returned record to JSON for the response.

### See It Yourself

Ask the builder for plain progress output to see which instructions rerun. Run the build twice, then change the status string and run it again. Compare the Maven step across those three builds: BuildKit can skip Maven if it has a matching step result. If the edited source has no matching result, Maven runs even if the dependency cache is warm.

```bash
docker build --progress=plain --tag orders-api:1.0.0 .

docker image inspect orders-api:1.0.0 \
  --format '{{json .Config.Entrypoint}} {{.Config.User}}'

docker inspect orders-api \
  --format '{{.State.Status}} {{json .NetworkSettings.Ports}}'

docker logs --timestamps orders-api
```

The image inspection shows what you packaged; container inspection shows what Docker applied to that particular run. Compare the two with the startup logs. A container can be in the `running` state before Tomcat listens, and rebuilding a tag does not update a container that was already created from it.

**Key points**
- BuildKit can skip a cached instruction; a cache mount can make an instruction cheaper when it does run.
- `JarLauncher` makes nested dependencies visible before calling the application’s main method.
- Boot creates Tomcat before it starts the connectors; a running JVM does not prove the API can accept traffic.
- Request threads reuse Spring’s singleton controller and service after startup.

## Make Startup and Shutdown Predictable

At release time, a container can appear healthy from the outside for the wrong reason. Docker knows the main process is running, but that process may still be initializing. Or Tomcat may be accepting requests while a dependency the service needs is unavailable. Readiness means the instance can accept useful traffic now; it is not the same as process status or port availability.

```mermaid
flowchart TD
    A["Container process running"] --> B{"Application port open?"}
    B -->|"No"| C["Check startup logs"]
    B -->|"Yes"| D{"HTTP check passes?"}
    D -->|"No"| E["Inspect HTTP response or connection error"]
    D -->|"Yes"| F["Send traffic"]
```
1. **Container process running** establishes that Docker has started the application process. Next ask **Application port open?** because the process can exist before Tomcat listens.
2. If **Application port open?** is **No**, **Check startup logs**. The app may still be starting or may have failed before the connector started. From outside the container, also verify that the published mapping targets the intended port.
3. If **Application port open?** is **Yes**, ask **HTTP check passes?**. A listening socket does not establish that the expected application responds correctly.
4. If **HTTP check passes?** is **No**, **Inspect HTTP response or connection error**. Check the status and body if the server responded; if the request timed out, investigate where it stalled.
5. If **HTTP check passes?** is **Yes**, **Send traffic** according to what the check proves. In this lesson it proves the fixed lookup works, not that a real database is ready.

### Fix the Startup Command, Not the Stop Timeout

This shell-form entrypoint looks almost the same as the one in the Dockerfile, but it adds a process between Docker and Java:

```dockerfile
ENTRYPOINT java -jar /app/orders.jar
```

Docker runs the shell form through a shell. The shell receives the container stop signal as the main process and is not required to forward it to Java. A service that works perfectly on startup can then lose in-flight requests when Docker eventually kills it. Do not count on a shell choosing to replace itself with Java.

```dockerfile
ENTRYPOINT ["java", "-jar", "/app/orders.jar"]
```

With the exec form, Java receives the stop signal directly. On this Linux image, `docker stop` sends `SIGTERM` by default, waits for the configured grace period, and uses `SIGKILL` if the process has not exited. `SIGTERM` gives the JVM a chance to run shutdown hooks, which are callbacks invoked during orderly JVM shutdown. `SIGKILL` does not. If you later add a startup script, have it end with `exec java ...` so it replaces the shell rather than leaving the shell as the main process.

Make the application’s shutdown policy explicit by extending `application.yml`. Graceful shutdown gives requests already in progress a chance to finish while stopping acceptance of new work. The Spring setting below limits the wait per lifecycle shutdown phase; it is not a guarantee about total process exit time.

```yaml
server:
  port: 8080
  shutdown: graceful

spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
```

Rebuild and recreate the container after changing packaged configuration. For this example, allow Docker more time than one Spring shutdown phase. For a real service, measure the whole shutdown under traffic and allow for every phase plus time to remove the instance from traffic.

```bash
docker stop --timeout 30 orders-api
docker logs --tail 30 orders-api
```

### Plan for Load and Replacement

A resource limit is a ceiling enforced outside the JVM. A memory limit applies to more than the Java heap, the memory area that holds Java objects. Thread stacks, class metadata, native allocations, and direct buffers also consume memory. Giving the whole container budget to the heap can cause the operating system to kill the process even when Java has not reported an `OutOfMemoryError`. Keep headroom and test with realistic request concurrency.

```bash
docker run --detach --name orders-api-limited \
  --memory 512m --cpus 1 \
  --env 'JAVA_TOOL_OPTIONS=-XX:MaxRAMPercentage=50.0' \
  --publish 127.0.0.1:18081:8080 \
  orders-api:1.0.0
```

These numbers are experiment inputs, not a recommendation for production. The JVM uses the percentage to size its maximum heap relative to the memory it sees; that setting does not cap total process memory. A CPU quota can also make startup slower or increase request latency under load. Validate startup and response times under the limits you actually deploy instead of assuming a result from an unconstrained laptop will carry over.

The base image tags in the Dockerfile are convenient for learning, but tags can be reassigned. For a release, record the tested image’s digest, a content-based identifier, and deploy by that digest. Pin the base images by digest when you need stable build inputs, and update those pins deliberately to pick up fixes. A digest identifies content; it does not tell you whether that content has been patched.

**Key points**
- Check a meaningful HTTP response before sending traffic; process status alone is insufficient.
- Exec-form `ENTRYPOINT` lets Java receive the stop signal directly.
- Leave memory outside the Java heap and test startup, requests, and shutdown under deployment limits.
- Promote the tested image by digest rather than rebuilding it for each environment.

## What Containerising a Spring Boot Application Is NOT

```mermaid
flowchart TD
    A["Runtime image"] -->|"Contains"| B["Packaged application and Java"]
    A -->|"Does not create"| C["Published host port"]
    A -->|"Does not require"| D["Build tools at runtime"]
    A -->|"Does not supply"| E["Deployment credentials"]
```
1. The **Runtime image** contains the **Packaged application and Java**. Those are the parts that must travel together to start this service.
2. The **Runtime image** does not create a **Published host port**. Docker must publish a port at run time for the host access used in this lesson.
3. The **Runtime image** does not require **Build tools at runtime**. Maven and the compiler finish their work before you start the service.
4. The **Runtime image** does not supply **Deployment credentials**. The environment running the container supplies them separately when the application needs them.

### Not Port Publishing

`EXPOSE 8080` records an intended port in the image. It does not create a host listener or change the port Spring Boot uses. A common wrong move is publishing 18080 to 18080 because 18080 is the port you want to type in your browser:

```bash
# Wrong: Tomcat still listens on container port 8080.
docker run --rm -p 127.0.0.1:18080:18080 orders-api:1.0.0

# Right: change the host port without changing Tomcat's port.
docker run --rm -p 127.0.0.1:18080:8080 orders-api:1.0.0
```

Run these commands as alternatives after stopping any container already using host port 18080. Both can start the Java process successfully. Only the second forwards your request to the port where Tomcat is listening. That distinction explains why green startup logs can accompany a failed host request.

### Not Running the Maven Development Command in Production

`mvn spring-boot:run` is useful when you edit and run an application from a checkout. Making it the production entrypoint couples startup to a project directory, Maven, compiled output, and the availability of dependencies that are not already cached. A replacement container can get stuck resolving an artifact before it starts serving traffic.

`java -jar /app/orders.jar` starts the packaged artifact directly. It still needs network access for services the application itself calls, but it does not need Maven repositories to load its packaged dependencies. A single-stage image can be an acceptable diagnostic tool when you intentionally need a compiler or build utilities. Do not ship that diagnostic image as the normal runtime.

### Not Baking Credentials Into the Artifact

A build argument is a value supplied to the image build. It is not a secret store. Neither a Dockerfile `ARG` nor an image `ENV` is an appropriate way to embed a database password: values can surface in build records or image metadata, depending on how they are used. Copying a credential file and deleting it in a later instruction also leaves the earlier layer unchanged.

If a build needs credentials to access a private Maven repository, use a BuildKit secret mount for the Maven step. For example, replace the build-stage `RUN` instruction with this variant; Maven reads the settings file from a temporary mount rather than from a file you `COPY` into the image.

```dockerfile
RUN --mount=type=cache,target=/root/.m2/repository \
    --mount=type=secret,id=maven_settings,required=true \
    mvn -B --settings /run/secrets/maven_settings package
```

With that variant, pass the settings file from outside the build context:

```bash
docker build \
  --secret id=maven_settings,src="$HOME/.m2/settings.xml" \
  --tag orders-api:1.0.0 .
```

For runtime credentials, use the deployment system’s secret mechanism instead. A build-time repository password and a runtime database password serve different processes at different times. Neither belongs in the JAR, and mounting a file safely does not help if the process prints its contents to the logs.

**Key points**
- `EXPOSE` describes a port; `--publish` creates a host mapping.
- Start the tested JAR, not a Maven development build.
- Keep credentials out of source files, image layers, and build arguments.

## Putting It All Together

The release unit is the image you tested, not the checkout you built it from. Your release check should match the operations you expect in deployment: start a fresh container, wait for a useful response, stop it cleanly, and remove it. Building the image successfully verifies packaging. The rest verifies that the packaged application actually runs as intended.

```mermaid
flowchart LR
    A["Built image"] --> B["Fresh container"]
    B --> C{"HTTP smoke check passes?"}
    C -->|"Yes"| D["Keep image for release"]
    C -->|"No"| E["Collect logs and inspect"]
    D --> F["Stop and remove container"]
    E --> F
```
1. The **Built image** starts a **Fresh container**. A new container avoids accidentally testing a process left running from an older image.
2. The **Fresh container** reaches **HTTP smoke check passes?** A smoke check is a small verification of an essential behavior; here it calls the known order endpoint with a time limit.
3. If **HTTP smoke check passes?** is **Yes**, **Keep image for release**. The tested image is the one you should publish and promote, subject to the rest of your release checks.
4. If **HTTP smoke check passes?** is **No**, **Collect logs and inspect** the failed run. A packaging problem, a wrong port, and a server-side failure have different fixes.
5. Both branches reach **Stop and remove container**. Stopping exercises the shutdown path, and removal frees the container name. The image remains available.

Use a separate name and host port so the release check does not depend on the container used earlier. The bounded retry allows startup time; the timeout keeps a wedged request from holding the check indefinitely.

```bash
docker build --tag orders-api:1.0.0 .
docker run --detach --name orders-api-smoke \
  --publish 127.0.0.1:18082:8080 \
  orders-api:1.0.0

curl --fail --silent --show-error \
  --retry 10 --retry-connrefused --retry-delay 1 \
  --retry-max-time 20 --max-time 2 \
  http://127.0.0.1:18082/orders/42

docker stop --timeout 30 orders-api-smoke
docker logs --tail 30 orders-api-smoke
docker rm orders-api-smoke
```

This `curl` command fails on transport errors and HTTP status codes of 400 or higher, but does not require HTTP 200. In an automated release check, assert both HTTP 200 and the expected response body, then preserve the check’s exit status through cleanup. Otherwise a successful `docker rm` can hide a failed check if the CI script reports only the last command’s status.

You now have a clean boundary to debug. If Maven cannot package the application, inspect the build stage. If Java cannot start, inspect the image’s command, user, and JAR. If Tomcat starts but the host request fails, inspect both sides of the port mapping. If termination cuts requests short, inspect signal delivery and compare the actual shutdown time with the grace period. Each check answers a different question, so a failure tells you where to look next.

**Key points**
- Test a fresh container from the image you intend to release.
- Verify the request path and exercise shutdown, not just the build.
- Diagnose failures at the boundary where they occur: packaging, startup, networking, request handling, or shutdown.
