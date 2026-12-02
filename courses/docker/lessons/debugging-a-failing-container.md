# Debugging a Failing Container

At 09:14, the team deploys `orders-api`, a Java 25 service that accepts orders and checks its database before taking traffic. The dashboard shows the new container as running. The first request gets a 503, and someone suggests rebuilding the image.

The operator checks the failed revision before touching it. The container’s main process, the JVM, is still alive. Docker’s configured probe, a command that checks the service from inside the container, has failed three times. The probe output says the service returned 503; the application log says it tried to reach PostgreSQL at `127.0.0.1:5432`.

Inside this container, `127.0.0.1` means the container’s own loopback address. PostgreSQL runs in a different container named `postgres` on the same application network. Changing the database endpoint and recreating only `orders-api` restores service with the same image.

That works because the team separates three questions: did Docker start the process, did the process stay alive, and can the application serve a real request? Those questions require different evidence. A rebuild would have answered none of them.

**Container debugging is the practice of tracing a failure across Docker, the container’s main process, and the application to find the first boundary that did not behave as expected.**

## Start With the Container You Have

An image is the packaged filesystem and startup defaults. A container is one instance of that image, with its own configuration, process state, and writable filesystem. Start with the failed instance. A fresh instance from the same image can have different mounts, environment variables, networks, or resource limits.

```mermaid
flowchart TD
    A["Failed deployment"] --> B["Container record"]
    B -->|No record| C["Create or startup error"]
    B -->|Not running| D["Startup error or exit state and logs"]
    B -->|Running| E["Health and request path"]
    E -->|Probe fails| F["Probe output and dependency"]
    E -->|Probe passes or is absent| G["Client path and real request"]
```
1. **Failed deployment** starts with a symptom such as a 503 or a process that disappears. Identify the Docker host and deployment revision that produced it.
2. **Container record** means the instance Docker knows about, including instances that are stopped. Select its ID before a new deployment reuses the service name.
3. **Create or startup error** is the first lead when there is no record. Read the deployment command’s error and confirm that you are querying the right Docker daemon. A missing record alone does not tell you why it is missing.
4. **Startup error or exit state and logs** are the first evidence for an instance that is not running. Check whether the start request failed before Java launched or the main process started and then exited.
5. **Health and request path** are separate checks for a running instance. A live JVM does not prove that it accepts traffic.
6. **Probe output and dependency** show what a failed probe actually exercised. It may have failed to run its command, connect to the service, or get an acceptable response from the application.
7. **Client path and real request** matter even when a probe passes or no probe is configured. The probe may bypass the host port, reverse proxy, authentication, or the particular endpoint that users need.

### Take a Small Snapshot

Use the same Docker context as the deployer. A context selects the daemon that handles your commands. Record the container ID, then use it for the rest of the investigation. The commands below use the name to find the ID; if a replacement already exists, use `docker ps --all --no-trunc` and correlate the failed instance with deployment records instead.

```bash
docker context show
docker ps --all --no-trunc
container_id=$(docker inspect --type container --format '{{.Id}}' orders-api)
docker inspect --type container --format \
  'state={{json .State}} restarts={{.RestartCount}} image={{.Image}}' \
  "$container_id"
docker logs --timestamps --since 15m --tail 200 "$container_id"
docker events --since 15m --until "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --filter "container=$container_id"
```

The state snapshot includes whether Docker sees the process as running, its exit code, whether Docker marked it as OOM-killed, start and finish times, and health information if a probe is configured. OOM means out of memory. The restart count and timestamps help distinguish one failed launch from a process that repeatedly starts and dies. `docker events` adds a short timeline, not a durable audit log: recent history can be incomplete, and querying a specific ID won’t show events for a replacement.

`docker logs` is useful when the application writes to standard output or standard error and the logging setup makes that output available to Docker. It does not read arbitrary files inside the container. Empty output might mean the JVM never started, the application logged elsewhere, or the logging setup doesn’t support this read. Capture what’s available before removing the container or recreating the service.

Avoid sharing unrestricted `docker inspect` output. It can expose environment values, including credentials. Even a focused snapshot may contain sensitive text in a startup error or probe response. Review it before attaching it to an incident.

**Key points**
- Identify the failed container by ID, not just by service name or image tag.
- Separate a missing record, a stopped process, and a running but failing service.
- Capture timestamps, logs, and state before changing the instance.

## Reproduce the Failure Without Rebuilding

The example uses a Spring Boot `orders-api.jar` with Spring MVC, JDBC, and the PostgreSQL JDBC driver. Assume the existing application has an `/orders` endpoint and that the deployment policy requires a usable database connection before this instance takes traffic. Add a narrow HTTP endpoint to expose that decision. A readiness check asks whether a service can take traffic now; it does not ask whether restarting it would help.

```java
package com.example.orders;

import java.sql.Connection;
import java.sql.SQLException;
import javax.sql.DataSource;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ReadinessController {

    private static final Logger logger =
            LoggerFactory.getLogger(ReadinessController.class);

    private final DataSource dataSource;

    public ReadinessController(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    @GetMapping("/ready")
    public ResponseEntity<String> ready() {
        try (Connection connection = dataSource.getConnection()) {
            if (connection.isValid(1)) { // Check the borrowed connection.
                return ResponseEntity.ok("ready");
            }
        } catch (SQLException exception) {
            logger.warn("Readiness could not acquire or validate a connection, SQLState={}",
                    exception.getSQLState());
        }
        return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE)
                .body("database unavailable");
    }
}
```

`javax.sql.DataSource` is a Java SE interface, not a legacy Java EE API. `getConnection()` borrows from the application’s pool, which holds reusable database connections. Closing the borrowed connection returns it to the pool. `isValid(1)` asks the JDBC driver to validate the connection with a one-second timeout; that timeout does **not** include the earlier pool wait. The endpoint returns a short reason without giving the caller a stack trace or database address. Keep it off public routes, and apply a logging policy that won’t emit a warning on every failed probe indefinitely.

This `application.yml` configures the Hikari connection pool used in the example. The pool wait and driver connection timeout cover different operations. A thread can time out waiting for a pool slot even while a separate connection attempt is still in progress. `initialization-fail-timeout: -1` allows pool startup without a successful initial connection; it does not force other initialization code to tolerate a missing database. For this exercise, assume there is no database migration or other startup step that requires a live connection.

```yaml
spring:
  datasource:
    url: "${ORDERS_DB_URL}"
    username: "${ORDERS_DB_USER}"
    password: "${ORDERS_DB_PASSWORD}"
    hikari:
      connection-timeout: 1500
      initialization-fail-timeout: -1
```

The image deliberately includes `curl` so the probe can make an HTTP request inside the container. Its build accepts a Debian-family Java 25 JRE base selected and pinned by the application’s build pipeline. Adding a tool to the image costs space and adds a package to maintain. In a minimal image, choose a probe the image can actually run rather than assuming a shell or `curl` is present.

```dockerfile
ARG JAVA_BASE
FROM ${JAVA_BASE}
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY target/orders-api.jar app.jar
USER 10001:10001
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

Here is the relevant `compose.yaml` for a controlled reproduction. Assume `orders-postgres` is an existing network and the PostgreSQL service already has the network alias `postgres` and a configured `orders` database. Supply `ORDERS_DB_PASSWORD` through the local test environment, not a checked-in value. The JDBC `connectTimeout` in this example is in seconds.

```yaml
services:
  orders-api:
    image: orders-api:incident-demo
    environment:
      # Wrong: loopback points at orders-api, not at postgres.
      ORDERS_DB_URL: "jdbc:postgresql://127.0.0.1:5432/orders?connectTimeout=1"
      ORDERS_DB_USER: orders
      ORDERS_DB_PASSWORD: "${ORDERS_DB_PASSWORD:?set a test database password}"
    ports:
      - "127.0.0.1:18080:8080"
    networks:
      - backend
    healthcheck:
      test: ["CMD", "curl", "-fsS", "--max-time", "3", "http://127.0.0.1:8080/ready"]
      interval: 10s
      timeout: 4s
      retries: 3
      start_period: 20s

networks:
  backend:
    external: true
    name: orders-postgres
```

```mermaid
flowchart LR
    A["Docker probe"] --> B["orders-api loopback"]
    B --> C["ReadinessController"]
    C --> D["Hikari pool"]
    D -->|Wrong JDBC host| E["orders-api port 5432"]
    D -->|Correct JDBC host| F["postgres port 5432"]
```
1. **Docker probe** launches `curl` inside the application container. Its exit status reports probe success or failure.
2. **orders-api loopback** is the correct destination for this HTTP request: the probe and HTTP server share the container’s network view.
3. **ReadinessController** handles `/ready` and attempts to borrow and validate a database connection.
4. **Hikari pool** supplies an existing connection or tries to make one available. If it cannot supply one within the pool wait, the borrow fails.
5. **orders-api port 5432** is where the wrong JDBC URL directs new database connections. There is no PostgreSQL listener there in this setup, so the endpoint returns 503.
6. **postgres port 5432** is where the corrected JDBC URL directs connections. On the shared network, the name resolves to the database container. Readiness returns 200 when the application borrows a connection, the JDBC driver validates it, and the borrowed handle closes successfully.

Change only the endpoint in `compose.yaml`:

```yaml
      # Right: the database is a peer on the shared network.
      ORDERS_DB_URL: "jdbc:postgresql://postgres:5432/orders?connectTimeout=1"
```

A plain restart of the existing container reuses its stored environment. It does not apply a change to `compose.yaml`. In the controlled reproduction, capture the failed instance’s evidence first, then ask Compose to replace that service with the new configuration, without pulling or building another image.

```bash
docker compose up -d --no-deps --no-build --pull never --force-recreate orders-api
replacement_id=$(docker compose ps -q orders-api)
docker inspect --format '{{json .State.Health}}' "$replacement_id"
curl --fail-with-body --max-time 5 http://127.0.0.1:18080/ready
```

The first host request can race startup. Wait for Docker to report a successful probe, then make a request to the affected application route from the same client path that originally returned 503. `/ready` verifies the database check; it does not verify an order write, the proxy route, or client credentials. Use a safe test order or a read-only request that exercises the failing path.

**Key points**
- A probe’s loopback address is relative to where the probe runs.
- Pool acquisition, connection validation, and the outer probe have separate time limits.
- Apply changed container configuration by replacing the container, then verify the original request path.

## Under the Hood

On a Linux Docker Engine host, the `docker` client talks to the Docker Engine API. The daemon, `dockerd`, owns the container configuration and state that the API exposes. It uses `containerd` to manage running tasks. The `containerd` shim is a separate host process that supervises a container task and reports its exit; it is not the application’s parent shell inside the container. With the usual `runc` runtime, `runc` sets up and starts the process and does not remain as the long-lived process supervising the JVM. Docker Desktop runs Linux containers inside a Linux VM, so the corresponding kernel evidence is in that VM, not in the desktop host kernel.

```mermaid
sequenceDiagram
    participant CLI as CLI
    participant Engine as dockerd
    participant Runtime as Runtime stack
    participant App as JVM
    participant Probe as curl
    CLI->>Engine: Create container
    CLI->>Engine: Start container
    Engine->>Runtime: Create and start task
    Runtime->>App: Start java as PID 1
    Engine->>Runtime: Start probe exec
    Runtime->>Probe: Launch curl in container
    Probe->>App: GET /ready
    App-->>Probe: HTTP 503
    Probe-->>Runtime: Exit with failure
    Runtime-->>Engine: Report probe exit
    CLI->>Engine: Inspect container
    Engine-->>CLI: Return state and probe log
```
1. **CLI** sends **dockerd** a create request containing the image reference and instance configuration. Docker records the container even though Java is not running yet.
2. **CLI** sends **dockerd** a start request. This is distinct from creating the record; a recorded container can fail to start.
3. **dockerd** asks the **Runtime stack**, represented here by `containerd`, its shim, and `runc`, to create and start the task. A task is the runtime representation of the process and its execution state.
4. **Runtime stack** starts the **JVM** directly as process ID 1 in the container, because the Dockerfile uses an array-form `ENTRYPOINT` and this example does not insert an init process or wrapper.
5. **dockerd** schedules a health check and asks the **Runtime stack** to execute the configured command inside the running container. It does not start a second container.
6. **Runtime stack** launches **curl** as another process with the container’s filesystem and network view. The probe exists independently of the JVM’s threads.
7. **curl** sends `GET /ready` from inside the container to the **JVM**’s HTTP server over loopback.
8. **JVM** returns HTTP 503 after its request-handling code fails to get a usable database connection. It stays alive.
9. **curl** exits with a failure status because the command uses `-f`. The probe process, not the JVM, has terminated.
10. **Runtime stack** reports that probe exit to **dockerd**. Docker updates the probe result and the health state it derives from recent checks.
11. **CLI** sends an inspect request to **dockerd**. This asks for recorded state; it does not run a new probe.
12. **dockerd** returns the main process state and recent probe results. The caller can see a running process and an unhealthy container in the same response.

### What Startup Actually Builds

At creation, Docker combines image defaults with instance settings such as the entry point, environment, mounts, and health-check command. At start, the runtime uses that configuration to prepare the application’s execution environment. A mount places a filesystem at a path; a bind mount can cover files already present at that path in the image. A namespace controls what processes, mounts, or network interfaces a process can see. A control group, or cgroup, accounts for resources and can enforce limits on the processes in it. If a mount cannot be prepared or the entry point cannot execute, there may be no Java process and no Java log.

The kernel assigns Java process ID 1 in the container’s PID namespace. That same process has a different ID on the Linux host. Only after Java starts can Spring build the application context and create its singleton objects, including the controller and data source. With embedded Tomcat, creating the web server object is not the same as accepting traffic: Boot starts the web server lifecycle after building the regular singletons. A probe that connects earlier can get a connection error without ever reaching Spring MVC.

Once Tomcat is listening, `DispatcherServlet` routes the request to `ReadinessController`. In this example, a Tomcat request thread calls `DataSource.getConnection()` and may block while Hikari waits for a connection to become available. The pool tracks borrowed and idle connections and can create new connections on separate pool threads. The PostgreSQL driver opens the database socket from that same container network view. A wrong address therefore fails at the database connection boundary even though HTTP routing, the controller, and the JVM are working.

### What State and Exit Codes Mean

Docker’s probe record contains recent check timings, exit statuses, and captured output. `starting`, `healthy`, and `unhealthy` describe that probe, not the kernel’s judgment about the JVM. A configured start period gives initialization failures a grace window, and repeated counted failures can move health to `unhealthy`. Standalone Docker restart policies respond to the main process exiting; they do not restart an otherwise running container just because it is unhealthy. A separate deployment controller can impose different behavior.

If the main process exits instead, the runtime reports its status. Docker records that status and the finish time, then evaluates any configured restart policy. Exit code `137` is consistent with `SIGKILL`, a signal the process cannot catch. It is not proof of an out-of-memory kill: a manual kill or a stop that exceeded its grace period can also end in `SIGKILL`. Correlate `.State.OOMKilled`, recent Docker events, and kernel or cgroup evidence on the daemon host. A JVM `OutOfMemoryError` in application logs is another distinction: Java can throw it without the kernel killing the process.

### See It Yourself

Run these commands against the failing reproduction. The first command reads Docker’s record. The second starts your own curl process inside the container. The third makes the same HTTP request through the published host port; it works from the daemon host in this example, not necessarily from a machine using a remote Docker context.

```bash
docker inspect --format \
  '{{range .State.Health.Log}}{{println .Start .ExitCode .Output}}{{end}}' \
  "$container_id"
docker exec "$container_id" curl -sS -i --max-time 3 \
  http://127.0.0.1:8080/ready
curl -sS -i --max-time 5 http://127.0.0.1:18080/ready
```

The manual requests intentionally omit `-f` so you can read the response body on a 503. A 503 with `database unavailable` means the caller reached the controller. A connection failure means no such HTTP response was obtained: check whether Java is listening and whether you used the right port and network path. If Docker instead reports that `curl` could not execute, inspect the probe command and the image before changing Java code.

**Key points**
- Docker’s container record can exist without a running application process.
- Docker launches a probe as a separate process; a failed probe is not a JVM exit.
- A 503 and a connection failure point to different boundaries.
- Attribute a kill using correlated evidence, not exit code `137` alone.

## Debug Under Load Without Making It Worse

At peak traffic, the first failing component might be a shared resource rather than a broken setting. Suppose the PostgreSQL server slows down and all connections in the application pool stay borrowed. `/ready` now waits for the same pool as `/orders`. That can be a useful signal if the service cannot do meaningful work without a connection. It also means the check competes for resources and can cause every replica to report unready at once. Decide explicitly whether the routing layer should remove all instances during a shared dependency outage.

```mermaid
flowchart TD
    A["Live JVM with slow requests"] --> B["Same incident time window"]
    B --> C["Thread snapshot"]
    B --> D["Pool and database metrics"]
    B --> E["Container resource evidence"]
    C --> F["Compare competing explanations"]
    D --> F
    E --> F
```
1. **Live JVM with slow requests** is a running process that misses the service’s response deadline. You can still inspect it, but diagnostics share resources with real traffic.
2. **Same incident time window** means aligning observations with the bad requests and the same container ID. Otherwise, you can confuse a healthy replacement with the failing instance.
3. **Thread snapshot** shows where JVM threads were when captured. Several request threads waiting to borrow a connection suggest pool contention but do not explain why the pool is full.
4. **Pool and database metrics** show whether connections remain borrowed and whether the database has slow queries, lock waits, or connection failures. Use them to distinguish scarce pool slots from a network failure that prevents the pool from filling.
5. **Container resource evidence** shows whether CPU or memory limits might explain the slowdown. Current usage is a snapshot; throttling and OOM counters are more useful when you can compare them across the incident window.
6. **Compare competing explanations** means choosing an intervention only after checking which observations support it. Raising the pool size can add load to an already saturated database; raising a memory limit will not fix a wrong URL.

### Inspect the Live Process Selectively

Start with one low-cost snapshot. If a JDK build of the same application is already deployed for diagnostics and includes `jcmd`, take one thread dump as the same effective user as the JVM. The command targets PID 1 only because this example runs Java directly as PID 1. In a different image, identify the Java PID first. JVM attach must also be permitted; the JRE image shown earlier is not assumed to include `jcmd`.

```bash
docker stats --no-stream "$container_id"
docker exec "$container_id" jcmd 1 Thread.print > orders-api-threads.txt
```

One thread dump shows where threads are, not how long they were there. If necessary, take a second one after a short interval and compare with the pool metrics. Store dumps with restricted access. Do not start with a heap dump on a saturated instance: writing a copy of the heap can consume time and storage, and the dump can contain customer data. If Java has already exited, there is nothing for `jcmd` to attach to. Use the recorded exit evidence instead.

Measure from the right location. A successful request to `127.0.0.1:18080` on the daemon host confirms the shown IPv4 loopback mapping reaches the service. It does not prove that a reverse proxy can reach it or that a remote client can resolve the service name. Conversely, `docker exec` bypasses the published port entirely. Check one hop at a time and stop when you find the first one that fails.

If you suspect a wrong bind mount, compare the mounted destination with the image’s expected file path. For example:

```bash
docker inspect --format \
  '{{range .Mounts}}{{println .Type .Source "->" .Destination}}{{end}}' \
  "$container_id"
```

This reads metadata and works on a stopped container. It does not prove that the running UID can read the mounted files. If you need to reproduce that problem, use the same image, user, mount target, and a sanitized copy of the input in isolation. If the process is crash-looping, `docker exec` is unreliable because it requires a running task. A controlled reproduction is safer than repeatedly trying to race startup on the production instance.

**Key points**
- Check competing explanations against evidence from the same instance and time window.
- A database-aware readiness check consumes some of the resources it is measuring.
- Use `docker exec` for a live task; use recorded state and an isolated reproduction for a stopped one.
- Collect the smallest diagnostic that distinguishes the likely causes.

## What Container Debugging Is NOT

```mermaid
flowchart LR
    A["Symptom"] --> B["Evidence"]
    B -->|Process or mount failure| C["Startup boundary"]
    B -->|Application returns an error| D["Application boundary"]
    B -->|Only external requests fail| E["Traffic boundary"]
    C --> F["Targeted change"]
    D --> F
    E --> F
```
1. **Symptom** is the report that starts the incident, such as a 503 or an unavailable instance. It does not specify the fix.
2. **Evidence** is an observation tied to a container and a time: an exit event, a response, a probe result, or a client failure.
3. **Startup boundary** is the first place to investigate if Docker cannot prepare a mount, launch the entry point, or keep the main process running long enough to serve.
4. **Application boundary** is where to investigate when a request reaches the service and receives an application-level error.
5. **Traffic boundary** is where to investigate when local requests work but the external ones do not. Compare host publishing, proxy routing, and the client’s route to the service.
6. **Targeted change** addresses the first demonstrated fault. Recheck that boundary and then run the original request so you know whether users are actually unblocked.

### Not Rebuilding Until It Starts

Rebuilding changes more than one variable if dependencies, base images, or build inputs move. It may also discard the failed instance when the new image is deployed. When an unchanged image works with a corrected JDBC endpoint, keep the fix in deployment configuration. Rebuild when the evidence points to the image itself: for example, a missing executable, a wrong entry point, or an application defect.

### Not Treating Health as a Restart Command

Changing the example’s readiness probe to `curl -fsS http://127.0.0.1:8080/ready || true` in a shell would hide a real failure. Making a separate watchdog kill Java on every readiness failure can be worse: during a shared database outage it can create a wave of restarted applications opening new connections. Keep the meaning of the probe explicit. If a dependency outage should stop traffic but not kill the JVM, keep those decisions separate.

### Not Turning the Production Container Into a Toolbox

Installing packages, editing files inside the running container, or restarting it with elevated privileges all change the conditions you are investigating. An edited container can appear fixed and then fail again at the next deployment. Prefer read-only metadata, existing diagnostics, and an isolated reproduction. If a higher-privilege diagnostic is essential, use the incident procedure and collect only the evidence you need.

**Key points**
- Change the image only when the failure belongs to the image.
- Do not hide a failing probe or equate failed readiness with a request to restart.
- Keep diagnostic changes out of the deployed application instance when possible.

## Putting It All Together

The failed deployment begins with one report: users receive a 503. Docker inspection narrows that to a running JVM and a failing local probe. A direct request to `/ready` returns the application’s `database unavailable` body. The exception timing and deployed JDBC address then explain why the app cannot borrow a usable connection. That evidence supports a configuration correction, not an image rebuild or a larger memory limit.

```mermaid
flowchart LR
    A["Capture failed ID"] --> B["Locate first failure"]
    B --> C["Correct JDBC host"]
    C --> D["Replace orders-api only"]
    D --> E["Verify probe and client"]
    E --> F["Record cause and guardrail"]
```
1. **Capture failed ID** saves the failed instance’s identity, image ID, state, probe history, and relevant log times before it disappears.
2. **Locate first failure** distinguishes a healthy HTTP listener from the failing database connection. The in-container request reaches `/ready`, but the JDBC URL points back at `orders-api`.
3. **Correct JDBC host** changes the endpoint to `postgres:5432` on the network shared by the application and database. Credentials, image, and database data stay unchanged.
4. **Replace orders-api only** applies the updated environment because the old container keeps the environment it was created with.
5. **Verify probe and client** checks the new container’s health and repeats a safe request through the original client route. Compare the replacement’s image ID with the one you recorded.
6. **Record cause and guardrail** preserves the evidence that distinguished the failure, and adds a deployment smoke test that exercises a route requiring a database connection before the new revision receives full traffic.

For the incident record, keep three claims separate: what users observed, what the failed instance proved, and what made the same request succeed. Here, users observed a 503; the failed instance proved that HTTP worked but database acquisition did not; and an endpoint change restored traffic without an image change. That chain is more useful on the next call than a list of commands someone happened to run.

**Key points**
- Preserve evidence before replacing a failed instance.
- Follow the request until you reach the first boundary that failed.
- Verify the repair from the original client path, not just with a green local probe.
