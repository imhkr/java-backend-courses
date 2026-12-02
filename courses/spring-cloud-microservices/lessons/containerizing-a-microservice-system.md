# Containerizing a Microservice System

You write the first Dockerfile the afternoon the deadline is closest. It copies the source into a Java development kit image, builds the jar with Maven, and starts it. `docker compose up` brings the order service and its database to life on your laptop, and for a while that is enough.

The problems arrive together, weeks later. The image carries a compiler and a Maven cache the running service never reads. A one-line change to a controller invalidates the cached build step, so CI downloads dependencies again. The service runs as root because nobody wrote a `USER` line.

The memory problem is the one that pages you. A container with a 512 MiB limit disappears during a traffic spike. The platform reports `OOMKilled`, but there is no Java heap exception. You budgeted for the heap and forgot that the container limit also covers memory the JVM uses outside the heap.

Then identity becomes a problem. `orders:latest` points at different bytes on different days. Two environments claim to run the same service and disagree about what it does. Every incident starts with the question of which build is actually running.

The fix is to build once and deploy by content identity. You build an image that contains only what the service needs to run, give the process a measured memory budget, and tell the platform how to recognize a service that is ready to handle traffic and how long to wait when stopping it.

**Containerizing a microservice system is the practice of packaging each service as an immutable image and defining how the platform starts, limits, checks, and stops the process created from it.**

## The Image Is the Unit of Deployment

A jar contains your application. A container image adds the filesystem and startup configuration needed to run it. A container is an instance created from that image with its own runtime configuration and writable state. It can exist before startup and remain after its process exits. The image fixes the default user and startup command; the deployment supplies the resource limits, environment variables, and probe settings.

An image manifest describes the image configuration and filesystem layers. A digest is a hash of that manifest, or of an index that points to manifests for multiple platforms. A registry stores and serves these objects. A tag is a name the registry resolves to one of them, and it can be moved.

```mermaid
flowchart LR
    A["git push"] --> B["CI build"]
    B -->|"Push manifest or index and blobs"| D["Registry"]
    B -->|"Capture published digest"| C["Deployment image reference"]
    C -->|"Supply digest reference"| E["Orchestrator"]
    E -->|"Pull by digest"| D
    D -->|"Serve image content"| E
    E --> F["Running service"]
```

1. `git push` sends the source and Dockerfile to the repository. Both are reviewed inputs.
2. `CI build` runs the Docker build. It packages the tested application and its runtime into an image rather than leaving a jar on the build runner.
3. `Registry` stores the pushed manifest or index and the referenced image content so other machines can pull the build.
4. `Deployment image reference` records the digest of the published manifest or index. A different manifest or index has a different digest.
5. `Orchestrator`, the platform that starts and stops service instances, pulls the digest specified in the deployment.
6. `Running service` starts from those bytes with the environment and limits supplied by that deployment. An incident can start with a known image rather than a guess about a tag.

Publish a commit tag such as `ghcr.io/example/orders:${{ github.sha }}` to make builds easy to find. Deploy `ghcr.io/example/orders@sha256:...`, using the digest reported when the image was pushed. A commit tag is useful for a human looking through a registry; the digest is the reference that prevents a later push from changing what gets deployed.

A digest does not make two deployments equivalent. An identical Orders image can work in staging and fail in production because the database address, credentials, or memory ceiling differs. Record the image digest together with the deployed configuration revision so you can investigate both.

**Key points**
- Use tags to find builds and digests to deploy fixed content.
- The image sets runtime defaults; the deployment supplies configuration and limits.
- Record the image digest and configuration revision for each release.

## One Dockerfile, Ordered by Change Frequency

### The version that ships the build tools

```dockerfile
FROM eclipse-temurin:25-jdk
WORKDIR /app
COPY . .
RUN ./mvnw -B -q package -DskipTests
CMD ["java", "-jar", "target/orders-0.0.1-SNAPSHOT.jar"]
```

`COPY . .` puts the source ahead of the Maven build, so a file change in the copied context invalidates the build step. This image ships the development kit, the source, and the Maven files used to build it. It also leaves the application running as root. The problem is not that the jar was built in Docker; it is that the build filesystem became the runtime filesystem.

### The multi-stage version

A multi-stage Dockerfile gives the build and runtime separate filesystems. The builder compiles and packages the service. The runtime stage copies only the extracted application. The example assumes you have committed `mvnw` and `.mvn/`, made `mvnw` executable, and run the tests in CI before packaging with `-DskipTests`.

```dockerfile
# syntax=docker/dockerfile:1

FROM eclipse-temurin:25-jdk AS builder
WORKDIR /src
COPY .mvn/ .mvn/
COPY mvnw pom.xml ./
RUN --mount=type=cache,target=/root/.m2 ./mvnw -B -q dependency:go-offline
COPY src/ src/
RUN --mount=type=cache,target=/root/.m2 ./mvnw -B -q package -DskipTests
RUN java -Djarmode=tools -jar target/orders-0.0.1-SNAPSHOT.jar extract --layers --launcher --destination /out

FROM eclipse-temurin:25-jre AS runtime
RUN groupadd --gid 10001 app \
    && useradd --uid 10001 --gid app --no-create-home --home-dir /app app
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=builder --chown=app:app /out/dependencies/ ./
COPY --from=builder --chown=app:app /out/spring-boot-loader/ ./
COPY --from=builder --chown=app:app /out/snapshot-dependencies/ ./
COPY --from=builder --chown=app:app /out/application/ ./
USER 10001:10001
EXPOSE 8080
ENV JAVA_TOOL_OPTIONS="-XX:MaxRAMPercentage=75 -XX:+ExitOnOutOfMemoryError"
ENTRYPOINT ["java", "org.springframework.boot.loader.launch.JarLauncher"]
```

A layer captures a filesystem change in the image. BuildKit, Docker's build backend, also caches the results of build steps. Copying `pom.xml` before `src/` lets BuildKit reuse the dependency preparation step when only the application changes. The cache mount gives Maven a directory it can reuse on the same builder; the contents of `/root/.m2` do not become an image layer.

The final `COPY` instructions solve a separate problem: the registry can reuse unchanged runtime layers across builds. If you update one controller and leave the dependencies unchanged, the packaging step still runs, but the application is the only one of the four logical layers whose content should need to change. `curl` is included specifically for the Compose health check. Leave it out if your platform makes the HTTP probe from outside the container.

```mermaid
flowchart TD
    A[".mvn/, mvnw, and pom.xml copied"] --> B["Dependency preparation"]
    B --> C["src copied"]
    C --> D["Package jar"]
    D --> E["Extract layers"]
    E --> F["Runtime image"]
```

1. `.mvn/, mvnw, and pom.xml copied` supplies Maven's build definition and wrapper files without copying the frequently changed source.
2. `Dependency preparation` runs `dependency:go-offline` with a cache mount. If `package` needs additional artifacts, it uses the same mount.
3. `src copied` introduces the application source. A source-only edit leaves the inputs to dependency preparation unchanged.
4. `Package jar` compiles the service and repackages it as a Spring Boot jar with `BOOT-INF/layers.idx`, the list of files assigned to the logical layers.
5. `Extract layers` writes separate directories for dependencies, the Spring Boot loader, snapshot dependencies, and application files.
6. `Runtime image` combines those directories in order, sets the numeric user, and declares `JarLauncher` as the startup class.

### The application behind it

The example writes orders to PostgreSQL and reads their totals back. It has a database dependency that can hold up startup and an HTTP endpoint you can call to tell an application failure from a container startup failure.

Use this `pom.xml`:

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>4.2.0</version>
  </parent>
  <groupId>com.example</groupId>
  <artifactId>orders</artifactId>
  <version>0.0.1-SNAPSHOT</version>
  <properties>
    <java.version>25</java.version>
  </properties>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-data-jpa</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-actuator</artifactId>
    </dependency>
    <dependency>
      <groupId>org.postgresql</groupId>
      <artifactId>postgresql</artifactId>
      <scope>runtime</scope>
    </dependency>
  </dependencies>
  <build>
    <plugins>
      <plugin>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-maven-plugin</artifactId>
        <configuration>
          <layers>
            <enabled>true</enabled>
          </layers>
        </configuration>
      </plugin>
    </plugins>
  </build>
</project>
```

Place each public type in its own file under `src/main/java/com/example/orders/`.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrderServiceApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderServiceApplication.class, args);
    }
}
```

```java
package com.example.orders;

import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.math.BigDecimal;
import java.util.UUID;

@Entity
@Table(name = "orders")
public class OrderEntity {

    @Id
    private UUID id;

    private BigDecimal total;

    protected OrderEntity() {
    }

    public OrderEntity(UUID id, BigDecimal total) {
        this.id = id;
        this.total = total;
    }

    public UUID getId() {
        return id;
    }

    public BigDecimal getTotal() {
        return total;
    }
}
```

```java
package com.example.orders;

import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;

public interface OrderRepository extends JpaRepository<OrderEntity, UUID> {
}
```

```java
package com.example.orders;

import java.math.BigDecimal;
import java.util.Optional;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderService {

    private final OrderRepository orders;

    public OrderService(OrderRepository orders) {
        this.orders = orders;
    }

    @Transactional
    public UUID place(BigDecimal total) {
        return orders.save(new OrderEntity(UUID.randomUUID(), total)).getId();
    }

    @Transactional(readOnly = true)
    public Optional<BigDecimal> total(UUID id) {
        return orders.findById(id).map(OrderEntity::getTotal);
    }
}
```

```java
package com.example.orders;

import java.math.BigDecimal;
import java.net.URI;
import java.util.UUID;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {

    private final OrderService orders;

    public OrderController(OrderService orders) {
        this.orders = orders;
    }

    @PostMapping("/orders")
    public ResponseEntity<Void> place(@RequestParam BigDecimal total) {
        UUID id = orders.place(total);
        return ResponseEntity.created(URI.create("/orders/" + id)).build();
    }

    @GetMapping("/orders/{id}")
    public ResponseEntity<BigDecimal> total(@PathVariable UUID id) {
        return ResponseEntity.of(orders.total(id));
    }
}
```

Use `src/main/resources/application.yml` for defaults and placeholders. A readiness probe asks whether this instance should accept traffic; the example combines Spring Boot's application readiness state with a database check.

```yaml
spring:
  application:
    name: orders
  datasource:
    url: "${DB_URL:jdbc:postgresql://localhost:5432/orders}"
    username: "${DB_USER:orders}"
    password: "${DB_PASSWORD}"
  jpa:
    hibernate:
      ddl-auto: update
  lifecycle:
    timeout-per-shutdown-phase: 20s
server:
  port: 8080
  shutdown: graceful
management:
  endpoints:
    web:
      exposure:
        include: health,info
  endpoint:
    health:
      probes:
        enabled: true
      group:
        readiness:
          include: readinessState,db
```

There is no default password. Supply `DB_PASSWORD` at runtime, not as a Docker build argument. `ddl-auto: update` is for the disposable demonstration database; in a real deployment run schema migrations separately and use `validate` so a schema mismatch fails visibly.

**Key points**
- Copy the build definition before the source so dependency preparation survives code edits.
- The Maven cache mount speeds builds; runtime layers reduce the amount of image content that changes.
- Ship a runtime without Maven or a compiler, and declare a non-root user.

## Under the Hood

Building the image resolves and packages files. Starting the image creates a Linux process, starts HotSpot, and refreshes a Spring application context. A successful build says nothing about whether the process can connect to PostgreSQL or finish starting within its deployment budget.

```mermaid
sequenceDiagram
    participant Dev as Dev
    participant BK as BuildKit
    participant MV as Maven
    participant JV as JVM
    participant TC as Tomcat
    Dev->>BK: docker build
    BK->>MV: package
    MV-->>BK: Boot jar and layer index
    BK->>JV: extract layers
    JV-->>BK: four layer directories
    BK-->>Dev: export image
    participant DR as Docker engine and runtime
    Dev->>DR: docker run -p 8080:8080 with DB configuration
    DR->>JV: execute java as PID 1
    JV->>TC: onRefresh creates server without listening connectors
    JV->>TC: finishRefresh starts server lifecycle and activates connectors
    Dev->>TC: connect via published host port 8080
```

1. `Dev` calls `docker build`. The Dockerfile frontend converts the instructions into a graph of operations for `BuildKit`, with the Dockerfile and build context as inputs.
2. `BuildKit` runs the `package` operation in the builder stage, giving `Maven` the source tree and the mounted local repository.
3. `Maven` writes the Boot jar and layer index to the builder filesystem. `BuildKit` records the result as an input for the next operation.
4. `BuildKit` starts a build-time `JVM` to run the jar's tools mode. This is a packaging operation; it does not start Spring.
5. The build-time `JVM` writes four layer directories. They become inputs for the runtime stage's four `COPY` instructions.
6. `BuildKit` exports the runtime image for `Dev`. The manifest references the exported layers and configuration, which contains the user and entrypoint.
7. `Dev` calls `docker run`. The container runtime mounts the image filesystem with a writable layer, applies process isolation and resource limits, switches to UID 10001, and executes `java` as PID 1 in the container.
8. The runtime `JVM` invokes `JarLauncher`, which builds the application class path from the merged layout and invokes `OrderServiceApplication.main`. The Spring refresh then creates `Tomcat`.
9. `Tomcat` begins listening on container port 8080 during `finishRefresh()`. `Dev` can connect through the published host port, although the readiness endpoint can still report that the application should not receive traffic.

BuildKit evaluates cache keys from the operation and its inputs. For `COPY src/ src/`, changed source content invalidates that step and the builder operations that depend on it. A cache mount works differently: Maven can mutate it without embedding those changes in the image or invalidating the operation based on the mount's contents. On an ephemeral CI runner, a new builder may have an empty Maven cache even when you can restore ordinary build layers. Measure a cold build as well as a warm one before deciding whether `dependency:go-offline` saves time on your runners.

At runtime, the Linux kernel enforces the limit through a control group, or cgroup. On cgroup v2, `memory.max` is the hard memory ceiling. HotSpot's container support is enabled by default on supported Linux configurations and accounts for a recognized container limit when sizing the heap. You do not need to tell Java 25 that it is in Docker. You do need to choose how much of the limit is available to the heap.

`JAVA_TOOL_OPTIONS` supplies VM options without putting a shell in the entrypoint. `-XX:MaxRAMPercentage=75` influences the maximum heap when you have not set `-Xmx` explicitly. At 512 MiB, 75 percent targets roughly 384 MiB of maximum heap, not a 384 MiB process. The space left over needs to accommodate class metadata, compiled code, thread stacks, direct buffers, and other memory charged to the container. The kernel can kill the process even when the Java heap has room.

The startup thread calls `SpringApplication.run`. Its servlet application context uses a `DefaultListableBeanFactory` that already exists when refresh begins. During `onRefresh()`, Boot creates embedded Tomcat and removes its service connectors before they can start listening. Refresh then finishes creating the non-lazy singletons, including the controller and JPA infrastructure. During `finishRefresh()`, `WebServerStartStopLifecycle` starts the web server and the connectors become active. Tomcat's request threads can now handle requests. Boot announces application readiness later in its startup sequence, so a listening socket is not proof of readiness.

Shutdown starts with a signal, not with a Spring method call. Exec form makes the JVM the process Docker signals. With shell form, Docker can signal the shell instead, leaving the JVM dependent on whether that shell forwards the signal.

```mermaid
stateDiagram-v2
    [*] --> Running: docker run
    Running --> Stopping: SIGTERM
    Stopping --> Exited: process exits
    Stopping --> Killed: stop timeout
    Exited --> [*]
    Killed --> [*]
```

1. `docker run` enters `Running` when the entrypoint starts. That describes the process, not whether it accepts requests.
2. `SIGTERM` moves the process into `Stopping`. HotSpot begins its shutdown sequence and runs the hook registered by Spring Boot.
3. Spring closes the context. `WebServerGracefulShutdownLifecycle` starts draining Tomcat before the web server stops. The shutdown phase has up to the configured 20 seconds to finish. When the process exits in time, `Exited` is the terminal outcome.
4. If the Docker stop timeout expires first, Docker sends `SIGKILL`. `Killed` is the terminal outcome: no shutdown hook can run after that signal, and an unfinished request can be cut off.

### See It Yourself

Build the image and inspect the heap without starting Spring or requiring a database:

```bash
docker build --progress=plain -t orders:dev .
docker history orders:dev
docker run --rm --memory=512m --entrypoint java orders:dev \
  -XshowSettings:vm -version
```

`--progress=plain` shows which build steps were cached. Run it again after editing one Java file and compare the dependency preparation and package steps. `-XshowSettings:vm` shows the estimated maximum heap; it does not measure the process's memory under traffic.

With the Compose stack running, inspect the container's limit and watch the stop events. Run the first two commands in one terminal, then run `docker compose stop orders` in another so the event stream is open before the stop.

```bash
docker compose exec orders cat /sys/fs/cgroup/memory.max
docker events --filter "container=$(docker compose ps -q orders)"
```

After the stop, inspect the retained container:

```bash
docker inspect --format 'oom={{.State.OOMKilled}} exit={{.State.ExitCode}}' \
  "$(docker compose ps -aq orders)"
```

A signal-related exit code alone does not prove an out-of-memory kill. Check `OOMKilled` alongside the application logs. A Java `OutOfMemoryError` and a kernel kill are different events, even though either can leave the service stopped.

**Key points**
- BuildKit caches operations; the registry stores image content; the kernel enforces runtime limits.
- Exec form puts the JVM where Docker can signal it directly.
- Tomcat listens after non-lazy singletons are created, but listening is not readiness.
- Compare `OOMKilled` with the JVM logs before changing heap settings.

## Compose, Probes and Limits

Short-form `depends_on` controls start order, not readiness. Starting PostgreSQL first does not mean that it has finished initialization or that it accepts network connections.

```yaml
services:
  orders:
    depends_on:
      - postgres # Start order only; no database health check is required.
```

If Orders reaches the database too early, Hikari, the JDBC connection pool, may not acquire a connection. Hibernate can then fail while building the entity manager factory, and the application can exit before its HTTP port opens. The following `compose.yml` checks whether PostgreSQL accepts TCP connections before starting Orders, then checks Orders' own readiness.

```yaml
name: orders-system

services:
  postgres:
    image: postgres:19-alpine
    environment:
      POSTGRES_DB: orders
      POSTGRES_USER: orders
      POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}"
    volumes:
      - pgdata:/var/lib/postgresql
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "orders", "-d", "orders"]
      interval: 5s
      timeout: 3s
      retries: 12
      start_period: 10s

  orders:
    build:
      context: .
      target: runtime
    image: "registry.example.com/orders:${TAG:-dev}"
    environment:
      DB_URL: "jdbc:postgresql://postgres:5432/orders"
      DB_USER: orders
      DB_PASSWORD: "${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}"
    ports:
      - "8080:8080"
    depends_on:
      postgres:
        condition: service_healthy # Wait for the database health check.
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://localhost:8080/actuator/health/readiness"]
      interval: 10s
      timeout: 3s
      retries: 6
      start_period: 30s
    mem_limit: 768m
    stop_grace_period: 30s

volumes:
  pgdata:
```

```mermaid
flowchart TD
    A["PostgreSQL starts"] --> B["Database health check"]
    B -->|"Fails; health still starting"| C["Compose waits"]
    C --> B
    B -->|"Fails; dependency becomes unhealthy"| H["Compose startup fails"]
    B -->|"Passes"| D["Orders starts"]
    D --> E["Orders readiness check"]
    E -->|"Passes"| F["Orders is healthy"]
    E -->|"Keeps failing"| G["Orders is unhealthy"]
```

1. `PostgreSQL starts` and initializes its data directory on the `pgdata` volume if needed. Compose has not yet started Orders.
2. `Database health check` runs `pg_isready` against TCP port 5432 inside the PostgreSQL container. This checks whether the server accepts connections, not whether Orders has the right password or schema.
3. On failure, `Compose waits` while Docker runs further checks. If PostgreSQL becomes unhealthy without ever passing, Compose cannot satisfy the startup dependency.
4. On success, `Orders starts`. It uses the service name `postgres` for the database address on the Compose network and obtains credentials from the environment.
5. `Orders readiness check` calls the application on its own loopback address. It tests the listening HTTP server, Boot readiness state, and database health.
6. When the check passes, `Orders is healthy`. The status is observable in Compose; it does not control whether the host port is published.
7. If the readiness check keeps failing and exhausts the configured threshold, `Orders is unhealthy`. That status does not, by itself, restart the process or remove traffic from its published port.

`start_period` gives initialization time by excluding failures from the retry threshold until the period expires or the first check succeeds, whichever comes first. It does not delay checks or make a blocked startup healthy. Inspect Orders' logs if the application burns through that period: a missing password, an unreachable database, and slow schema work can produce the same connection-refused symptom at the probe.

The example's 768 MiB limit and 75 percent heap target are starting settings, not capacity estimates. Under representative load, look at container memory as well as heap usage. Request concurrency, database connections, and native allocations can consume the gap between the two. If the container hits the limit while the heap still has room, lowering the heap target can buy headroom, but it can also increase garbage collection or leave too little space for live objects. Confirm the result under the same load.

`stop_grace_period` gives Docker 30 seconds before it forces termination. Spring's 20-second setting is per shutdown phase, not a guarantee that the entire process exits within 20 seconds. Observe shutdown with in-flight requests and leave room for the other phases and cleanup. If those cannot fit into the platform's stop budget, enlarge the budget or shorten the operations you are trying to drain.

**Key points**
- Use a dependency health condition for local startup order, not as a recovery policy.
- Compose health status does not restart a running container or gate its published port.
- Measure total container memory and keep the platform stop timeout longer than the observed drain.

## What Containerizing a Microservice System Is NOT

```mermaid
flowchart LR
    A["Service image"] --> B["Needs runtime configuration"]
    A --> C["Needs failure handling"]
    A --> D["Needs durable storage"]
```

1. `Service image` packages the process and its runtime. It makes that runtime repeatable, not the whole environment.
2. `Needs runtime configuration` means the deployment supplies the database address, credentials, and limits for that environment.
3. `Needs failure handling` means dependencies can disappear after startup and requests must fail predictably during the outage.
4. `Needs durable storage` means data that must survive replacement lives outside the container's writable layer.

### Not an environment baked into an image

The fallback `localhost` in `application.yml` is for running the jar directly on a developer machine with a local database. Inside the Orders container, `localhost` means Orders itself, not the host or the PostgreSQL container. Compose supplies `jdbc:postgresql://postgres:5432/orders` without rebuilding the jar. Use the same separation for credentials. Do not bake production values into image layers; deleting a file in a later layer does not remove it from an earlier one.

### Not a substitute for handling outages

The initial PostgreSQL health check is a startup gate. It cannot stop the database from disappearing ten minutes later. A liveness probe asks whether restarting the process is likely to help; do not put the shared database in that check. Otherwise a single database outage can cause every replica to restart together. Include the database in readiness only if the instance really cannot serve useful requests without it, as with this Orders example.

### Not durable storage

The named volume in `compose.yml` survives ordinary container replacement. It is still local storage managed by that Docker host, not a backup. `docker compose down` removes the containers but keeps the named volume; `docker compose down -v` deletes it. For production you also need a storage and recovery plan that survives losing the host, not just replacing a container.

**Key points**
- Promote the same image and inject environment-specific values at runtime.
- Startup ordering, readiness, and liveness answer different questions.
- A local volume preserves data across container replacement; it does not replace backups.

## Putting It All Together

Start with the same small system you will debug: one Orders process and one PostgreSQL database. Prove that the process becomes ready, can commit an order, can find that order after replacement, and can stop without being killed.

```mermaid
flowchart LR
    A["Build stack"] --> B["Check readiness"]
    B --> C["Write and read order"]
    C --> D["Replace Orders"]
    D --> E["Read same order"]
    E --> F["Stop stack"]
```

1. `Build stack` builds the Orders image and starts the database and service with the settings in `compose.yml`.
2. `Check readiness` waits for Orders to report healthy, separating the startup check from the business request.
3. `Write and read order` captures the `Location` header returned by `POST /orders` and reads that resource to confirm the write committed.
4. `Replace Orders` creates a new Orders container without restarting PostgreSQL. The old process and its writable layer are no longer involved.
5. `Read same order` uses the original `Location` and confirms the new process can read the same row.
6. `Stop stack` stops Orders, inspects its retained exit state for evidence of a forced kill, then removes the containers and network while keeping the named volume.

Run this from the directory containing `compose.yml`. The password in the command is for a throwaway local database only.

```bash
export POSTGRES_PASSWORD=orders-local-only
docker compose up --build --wait
curl -fsS http://localhost:8080/actuator/health/readiness

order_path=$(
  curl -fsS -D - -o /dev/null -X POST \
    'http://localhost:8080/orders?total=42.00' |
    awk 'tolower($1) == "location:" { sub(/\r$/, "", $2); print $2 }'
)
test -n "$order_path"
curl -fsS "http://localhost:8080${order_path}"

docker compose up -d --wait --no-deps --force-recreate orders
curl -fsS "http://localhost:8080${order_path}"
docker compose stop orders
docker inspect --format 'oom={{.State.OOMKilled}} exit={{.State.ExitCode}}' \
  "$(docker compose ps -aq orders)"
docker compose logs --timestamps orders
docker compose down
```

If the first readiness check fails, start with `docker compose ps` and `docker compose logs orders postgres`. If only the read after replacement fails, check that Orders still points to the same database. The replacement test proves that a new service process can find the old row. It does not prove that the database can recover from a lost volume or that the service can drain a long request. Test those failures separately.

In CI, run the tests before packaging, publish the image once, and capture the registry digest. Promote that digest rather than rebuilding the same commit for each environment. Repeat the design for each independently deployed service: each gets its own image and startup command, and each declares the dependencies and limits it needs. On the next page, you should be able to answer three questions quickly: which image ran, why it was not ready, and whether it exited on its own or was killed.

**Key points**
- Smoke-test readiness, a real database operation, and service replacement separately.
- Test shutdown and memory under representative traffic, not only with an idle process.
- Publish once and promote the same digest with environment-specific configuration.
