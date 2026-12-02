# Health Checks, Restarts and Signals

At 09:10, you deploy a new image of `orders-api`, a Spring Boot service that accepts orders. Docker shows the container as running, so your release script sends a request. The connection is refused. The Java process exists, but the HTTP server has not opened its port.

Later, a deployment stops the old container while it is handling a request. The image starts Java through a shell that stays in front of it. Docker asks the shell to stop, Java never gets the request to shut down, and Docker eventually kills the container. The customer sees a reset connection instead of an order confirmation.

You fix both problems without changing how orders are stored. The release script waits for an HTTP check to pass, the image runs Java directly, and the stop command allows enough time for requests already in progress to finish.

You also decide what to do when the application stops answering. A failed check gives you evidence, not an automatic restart. Docker can restart a process that exits, but it will not restart a running container just because its check fails.

**A health check records whether a container passes a test, a restart policy decides what happens after its main process exits, and a signal is an operating-system notification used to ask that process to stop.**

## Running Is Not Ready

A running container has a live main process. That tells you nothing about whether its HTTP socket is open or whether the application is ready to accept work. In a Spring Boot servlet application, for example, the application context can spend time creating beans before the embedded server starts accepting connections.

Readiness answers a more useful question: *Should I send this instance new work now?* For `orders-api`, the starting point is Spring Boot's Actuator readiness endpoint. Actuator adds operational endpoints to the application. Its readiness endpoint reports when Boot considers the instance available to accept traffic. It does not prove that every order operation will succeed, and it does not add a database check to the readiness group by default.

Docker runs a health check as a command inside the container. A command that checks `127.0.0.1` reaches the container's own network interface, not the Docker host. This makes the check independent of published ports. It also means that a local success does not prove a client outside the container can reach the service.

```mermaid
flowchart LR
    A["Docker starts Java"] --> B["Health starts as starting"]
    B --> C["Readiness command runs"]
    C -->|"Pass"| D["Health is healthy"]
    C -->|"Failure threshold reached"| E["Health is unhealthy"]
    E -->|"Later check passes"| D
```
1. **Docker starts Java:** The main process is running, even if Spring has not opened the HTTP port.
2. **Health starts as starting:** Docker tracks health separately from process state; there is no successful check yet.
3. **Readiness command runs:** The command calls the local HTTP endpoint. During startup, a failed attempt can leave the status at `starting`.
4. **Health is healthy:** A passing check sets the status to `healthy`. A release script can use that result before handing traffic to the instance.
5. **Health is unhealthy:** Consecutive counted failures at the configured threshold set the status to `unhealthy`. A later success moves it back to `healthy` without replacing the container.

A different question is liveness: *Is this process stuck in a way that restarting it could fix?* A database outage can make order creation fail without making the JVM unsalvageable. Restarting every instance during that outage can make recovery slower as each instance boots and tries to reconnect. Decide which question a check answers before you connect a response to it.

**Key points**
- `running` describes the main process; `healthy` means a check has passed on this start and the consecutive counted failures have not reached the configured threshold.
- Readiness is an admission decision, not proof that every operation works.
- Docker records health, but it does not route traffic or restart a container based on that status.

## Configure the Image and the Application

Start with a Spring Boot 4.2.0 application that includes `spring-boot-starter-webmvc` and `spring-boot-starter-actuator`. Use this `application.yml` to enable Actuator's availability probes outside Kubernetes and keep the readiness endpoint on the same port as the application. A separate management port can still answer while the application port is unavailable, which is not the test you want here.

```yaml
server:
  port: 8080
  shutdown: graceful # Let active requests finish during shutdown.
spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
management:
  endpoints:
    web:
      exposure:
        include: health
  endpoint:
    health:
      probes:
        enabled: true # Enable readiness and liveness outside Kubernetes.
```

The path used here is `/actuator/health/readiness`. Actuator normally maps `UP` to HTTP `200` and `OUT_OF_SERVICE` or `DOWN` to HTTP `503`. If you add Spring Security, make sure the check can reach this endpoint under your security rules. An unexpected `401` or `403` is a failed check, not evidence that the application failed to start.

Assume the build places the executable Boot jar at `target/orders-api.jar`. This example uses a Java 25 base image with `apt-get` and installs `curl` explicitly. A minimal runtime image may not have a shell, a package manager, or an HTTP client; the check must match the image you ship.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*
COPY target/orders-api.jar /app/orders-api.jar
EXPOSE 8080
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=10s --timeout=3s --start-period=40s --start-interval=2s --retries=3 \
  CMD ["curl", "--fail", "--silent", "--show-error", "--max-time", "2", "--output", "/dev/null", "http://127.0.0.1:8080/actuator/health/readiness"]
# Exec form makes Java the main process.
ENTRYPOINT ["java", "-jar", "/app/orders-api.jar"]
```

`HEALTHCHECK` sets a default check for containers created from the image. `curl --fail` makes an HTTP error response fail the command; without it, a completed HTTP exchange can count as success even when the server returns `503`. This command assumes the endpoint does not redirect. `--max-time 2` bounds the HTTP attempt, while Docker's three-second timeout bounds the entire command. The response body is discarded, but errors remain available in the check's diagnostic output.

```mermaid
flowchart LR
    A["Image defines check"] --> B["Docker starts curl"]
    B -->|"HTTP request reaches listener"| C["Readiness endpoint"]
    B -->|"Connection refused or transfer times out"| E["curl exits nonzero"]
    C -->|"HTTP 200 and successful transfer"| D["curl exits zero"]
    C -->|"HTTP 503"| E
    D --> F["Docker records result"]
    E --> F
```
1. **Image defines check:** The Dockerfile stores the command, timing, and failure threshold as image configuration; it does not run the check while building the image.
2. **Docker starts curl:** The engine starts a short-lived process inside the running container. It is separate from Java.
3. **Readiness endpoint:** The command connects to the same HTTP listener used by order requests, through the container's own `127.0.0.1`.
4. **curl exits zero:** HTTP `200` is a successful exchange, so `curl` exits with status zero.
5. **curl exits nonzero:** HTTP `503` makes `--fail` return a nonzero status. A refused connection or a timed-out request also fails the command.
6. **Docker records result:** The engine updates the container's health state and stores recent check results for inspection.

The `start-period` is a grace period for counting failures, not a delay before the first check. Docker uses the shorter `start-interval` while the container is still `starting` and within that period. If an early check succeeds, the instance becomes healthy and subsequent failures count even if the 40 seconds have not elapsed. The grace period therefore helps with slow boots, but it cannot hide an application that reports readiness too early.

Keep the check cheap enough to run even when the service is busy. It should not create a test order, take a lock on a shared resource, or start a chain of expensive calls. The HTTP client adds packages to the image and starts a process for each check. That is a reasonable cost for a small service, but choose it deliberately rather than assuming it is free.

**Key points**
- Probe the application port if you want to test the listener that handles application traffic.
- Use `curl --fail` so HTTP errors count as failures.
- `start-period` suppresses startup failures before the first success; it does not suppress checks.
- Build the check around the tools actually present in the image.

## Under the Hood

### From the Dockerfile to a Health Result

The Dockerfile stores two separate commands in the image: the entry point and the health check. When you run a container, Docker Engine combines that image configuration with your run-time options. The engine asks the container runtime to start the entry point. On Linux, Java is now process ID 1, or PID 1, in the container's PID namespace, the view of process IDs that the container gets. The JVM creates its own threads inside that process; they do not become separate containers.

Docker maintains a per-container health monitor in the daemon. It starts each check as an exec process in the existing container, using the same container network and resource limits. `curl` writes its request to a socket and waits. On the other side of that socket, an embedded Tomcat request thread handles the request; Docker does not call Spring code directly.

```mermaid
sequenceDiagram
    participant Engine as Engine
    participant Check as curl
    participant Web as Tomcat
    participant Probe as Readiness
    Engine->>Check: Start health command
    alt HTTP exchange completes before the check deadline
        Check->>Web: GET readiness path
        Web->>Probe: Route to Actuator to evaluate readiness
        Probe-->>Web: Return group health and mapped HTTP status
        Web-->>Check: Write HTTP response
        Check-->>Engine: Exit according to the HTTP result
    else Connection refused or curl times out first
        Check-->>Engine: Exit nonzero
    else Docker's check deadline expires first
        Engine->>Check: Cancel the health command
        Engine->>Engine: Record a timeout failure
    end
    Engine->>Engine: Update status and history
```
1. **Engine** starts **curl** as an exec process when the monitor's check interval elapses.
2. **curl** sends a request to **Tomcat** on port `8080`. If the listener is not open, the request fails without reaching **Tomcat**.
3. **Tomcat** handles the request on an HTTP request thread, and Spring MVC routes it to Actuator, shown as **Readiness**. **Readiness** reads the application's availability state.
4. **Readiness** returns the health status to the web layer. This answers whether Boot is accepting traffic; it does not run a sample order transaction.
5. **Tomcat** writes the HTTP response to **curl**. With the default status mapping, an instance refusing traffic reports HTTP `503`.
6. **curl** returns its exit status to **Engine**. Docker can also record a failure when the command exceeds its Docker-level timeout.
7. **Engine** updates the status, the consecutive-failure count, and a short history of recent results. None of these updates delivers a stop signal to Java.

On startup, Boot creates the embedded Tomcat server in `onRefresh()` without opening its application connectors. The connectors open when `WebServerStartStopLifecycle` starts during `finishRefresh()`, after singleton beans are built. At that point the socket can accept connections, but Boot still has startup work to finish. This is why an open port is a weaker condition than readiness.

Boot runs its `ApplicationRunner` and `CommandLineRunner` callbacks before it publishes `ReadinessState.ACCEPTING_TRAFFIC`. A runner can therefore delay readiness even after the port opens. In the default readiness group, `ReadinessStateHealthIndicator` reads the state from `ApplicationAvailability`. Actuator's `HealthEndpoint` exposes the configured group's result through the web layer. A background task that a runner starts and immediately returns from is different: Boot does not wait for that task unless the application arranges to do so.

A failed counted check increments Docker's failure streak. A passing check clears it and sets the state to `healthy`. Between checks, `docker inspect` reports stored results; it does not make a fresh HTTP request. That distinction matters during incidents: the last success is evidence about the time recorded in the check log, not a guarantee about the exact instant you read it.

### From `docker stop` to Process Exit

`docker stop` asks the engine to signal the main process, then waits for it to exit. The normal stop signal for Linux containers is `SIGTERM`; the Dockerfile in this lesson makes that choice explicit. If the process has not exited by the stop timeout, the engine sends `SIGKILL`. The first signal gives the program a chance to clean up. The second cannot be caught or handled.

```mermaid
sequenceDiagram
    participant CLI as CLI
    participant Engine as Engine
    participant JVM as Java
    participant Context as Spring context
    participant Web as Tomcat
    participant Runtime as Container runtime
    CLI->>Engine: Request stop with timeout
    Engine->>JVM: Send SIGTERM
    JVM->>Context: Shutdown hook closes the context
    Context->>Web: Start graceful shutdown
    alt Java exits before deadline
        Web-->>Context: Signal drain completion if requests finish within the phase budget
        Context-->>JVM: Finish context closure
        Runtime-->>Engine: Report main-process exit
    else Stop deadline expires during drain or later cleanup
        Engine->>JVM: Send SIGKILL
        Runtime-->>Engine: Report main-process exit
    end
```
1. **CLI** sends the stop request and timeout to **Engine**. The timeout is the outer deadline for the whole container stop.
2. **Engine** sends `SIGTERM` to **Java**, the main process in the example image.
3. **Java** begins orderly JVM shutdown. A JVM shutdown hook runs Boot's context close path, which starts shutting down the web server shown as **Tomcat**.
4. **Tomcat** stops accepting new connections for graceful shutdown and gives active requests a chance to finish. This returns control to the context shutdown path, which can still have other work to do.
5. If **Java** exits before the deadline, **Engine** observes the exit and the container stops. An explicit stop is not treated like an unexpected process failure for immediate restart.
6. If the deadline expires, **Engine** sends `SIGKILL` to **Java**. The kernel terminates it, so unfinished requests and cleanup do not get another chance.

The JVM shutdown hook runs on a JVM thread, not on Docker's monitor or a Tomcat request thread. Within Spring, closing the application context uses the lifecycle processor to stop `SmartLifecycle` components in phases. Boot's `WebServerGracefulShutdownLifecycle` initiates the server drain. `spring.lifecycle.timeout-per-shutdown-phase` bounds how long the lifecycle processor waits for asynchronous stop callbacks in each phase. It does not interrupt a blocking stop method or cap total context closure or JVM shutdown time. Docker's stop timeout still applies to the whole process.

Process exit produces an exit status. At this point the engine can evaluate a restart policy. `on-failure:3` permits up to three retries after a nonzero exit; a clean exit does not qualify. `unless-stopped` also covers clean exits and keeps an explicitly stopped container stopped across daemon restarts. Neither policy reads the readiness endpoint to make that decision.

### See It Yourself

Start the image using the commands in the final section, then run these commands from two terminals. The first follows health and lifecycle events. The second records the current result before requesting a bounded stop.

```bash
docker events --filter type=container --filter container=orders-api
```

```bash
docker inspect --format '{{json .State.Health}}' orders-api
docker top orders-api
docker stop --timeout 45 orders-api
docker inspect --format '{{json .State}}' orders-api
```

Read `.State.Health.Log` in the first inspection result for the recent exit statuses, timestamps, and diagnostic output. In the application log, look for Spring Boot's graceful shutdown messages. To follow the readiness decision in a debugger, put a breakpoint in `ReadinessStateHealthIndicator`. For the shutdown path, use `WebServerGracefulShutdownLifecycle.stop`. A suspended JVM can miss the probe or stop deadline, so debugging changes the timing you are observing.

**Key points**
- Docker runs the check as a separate process; Tomcat handles it as an ordinary HTTP request.
- The HTTP listener can open before Boot declares readiness.
- Spring's phase budget and Docker's whole-process stop timeout are different clocks.
- A restart policy acts on process exit, not on a health result.

## Production Failure Modes

### Do Not Leave a Shell in Front of Java

A wrapper is useful when you genuinely need to perform setup before starting the JVM. A wrapper that launches Java without replacing itself is a common cause of forced shutdowns. Docker signals the main process, not every descendant. A shell waiting on a child does not automatically forward the signal that Docker sends it.

```dockerfile
# Wrong: the shell remains the main process and no signal is forwarded.
ENTRYPOINT ["/bin/sh", "-c", "java -jar /app/orders-api.jar & wait"]
```

Use the direct Java entry point from the complete Dockerfile when no setup is needed. If you need a wrapper, its final command should replace the shell with Java. With `exec`, the new program takes over the same process ID rather than running as a child.

```bash
#!/bin/sh
set -eu
exec java -jar /app/orders-api.jar "$@" # Replace the shell with Java.
```

If the application manages child processes and needs help reaping them, Docker's `--init` option inserts a small init process as PID 1. It forwards signals and reaps exited children. It is not a reason to keep a wrapper that ignores signals between the init process and Java.

```mermaid
flowchart LR
    A["Docker sends SIGTERM"] --> B["Main process"]
    B -->|"Shell without forwarding"| C["Java does not get SIGTERM"]
    B -->|"Direct Java or exec wrapper"| D["Java gets SIGTERM"]
    C -->|"Container still running at deadline"| E["Docker sends SIGKILL"]
    D -->|"Java exits before Docker's deadline"| F["No forced kill; verify whether requests finished"]
    D -->|"Container still running at deadline"| E
```
1. **Docker sends SIGTERM** to the **Main process** when you request a normal stop.
2. If **Main process** is a shell without forwarding, **Java does not get SIGTERM**. It cannot start graceful shutdown in response to a signal it never receives.
3. If **Main process** is Java, either directly or after the wrapper calls `exec`, **Java gets SIGTERM** and starts orderly shutdown.
4. If Java exits before Docker's deadline, the engine observes the exit without forcing termination. Verify separately that active requests completed within Spring's drain budget.
5. If the container is still running at the deadline on either branch, **Docker sends SIGKILL**. Signal delivery makes graceful shutdown possible, not guaranteed.

### Budget for Traffic and for Shutdown

The example gives Spring 20 seconds per shutdown phase and Docker 45 seconds overall. Those are starting values, not a promise that 45 seconds is sufficient. Measure a stop under representative traffic, including requests waiting on another service. Set deadlines on those calls so a request cannot use up the entire drain window. Include time for other shutdown phases and resource cleanup when choosing the outer deadline.

If an external proxy routes traffic to the instance, remove the instance from its routing set before stopping it and allow that change to take effect. Otherwise the proxy can keep selecting an instance that has already stopped accepting connections. Waiting for Docker health to change is not a substitute: the next check may not run before the process exits.

A timeout or broken connection also does not tell a buyer whether an order was saved. The database can commit before the response reaches the client. If clients retry order creation, give them a way to identify the same order attempt so a retry does not create a duplicate.

### Read the Failure Before Choosing the Response

If the readiness command times out at peak load, restarting Java may add work at the worst moment. The probe shares the request listener, container CPU budget, and other resources with order traffic. Check HTTP latency, running request counts, and resource pressure before deciding whether the process is stuck or just overloaded. Repeated local successes paired with external failures point you toward routing or connectivity instead.

A process can also exit because it was killed for exceeding its memory limit. Do not infer that cause from exit status `137` alone: a forced stop can also end with that status. Inspect the engine's state and preserve the application logs before replacing the container.

```bash
docker inspect --format \
  'status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} restarts={{.RestartCount}}' \
  orders-api
docker logs --since 10m orders-api
```

A finite restart policy can limit repeated startup attempts when a setting is wrong, but it cannot repair the setting. An indefinite restart policy can keep trying when a host-level service is expected to recover. Choose based on the failure you want the host to handle, and alert on repeated exits even if the service becomes healthy between them.

**Key points**
- Start Java directly or use `exec` in a wrapper so it receives `SIGTERM`.
- Leave room in the Docker stop timeout for the entire shutdown, not just HTTP draining.
- Remove an instance from external routing before stopping it.
- Inspect health history, exit state, and logs before treating a restart as a fix.

## What Docker Health Checks Are NOT

```mermaid
flowchart LR
    A["Docker health result"] --> B["Inspection or alert"]
    C["Main process exit"] --> D["Restart policy decision"]
    E["External request"] --> F["Routing decision"]
    G["Order transaction"] --> H["Business result"]
```
1. A **Docker health result** gives an operator or monitoring system data for **Inspection or alert**. It does not exit the process.
2. A **Main process exit** is what gives the engine a **Restart policy decision** to make.
3. An **External request** reaches the proxy or other caller responsible for the **Routing decision**. That component must explicitly use a health signal if it wants to avoid unready instances.
4. An **Order transaction** produces a **Business result**: the order is accepted, rejected, or fails. The health check does not execute that transaction.

### Not a Restart Policy

There is no Docker Engine setting that makes `--restart` act on `unhealthy`. The following command overrides the image check with one that always fails. It is a demonstration, not a configuration to deploy. Once the failure threshold is reached, expect the container to be `unhealthy` while its main process is still running, provided the application itself starts successfully.

```bash
docker run -d --name orders-health-demo \
  --health-cmd='exit 1' --health-interval=2s \
  --health-start-period=0s --health-retries=1 \
  --restart=on-failure:3 orders-api:local
docker inspect --format \
  '{{.State.Status}} {{.State.Health.Status}} {{.RestartCount}}' \
  orders-health-demo
```

Wait a few seconds and repeat the inspection. The restart count does not increase merely because the check keeps failing. If you need automatic recovery from a live but wedged process, that is a separate policy with separate failure criteria. Do not treat every readiness failure as evidence that killing Java is the right response.

### Not a Traffic Gate

Publishing a port creates a host-to-container mapping. Docker does not disable that mapping when the container becomes `unhealthy`; clients still need a reachable host binding and a listening application. This request goes straight to the published application port. It can reach Tomcat as soon as the listener opens, regardless of the stored health state.

```bash
# This tests the published port, not whether a router has admitted the instance.
curl --fail --show-error http://127.0.0.1:8080/actuator/health/readiness
```

A release check can wait for readiness before promoting an instance. A proxy can check readiness continuously. Both have to be configured to act on the result. A one-time wait at deploy time cannot remove the instance from routing if it becomes unready later.

### Not an Order Transaction Test

Actuator readiness is intentionally narrow. A `200` does not prove that credentials are accepted by the database, that a schema migration preserved a particular query, or that the client can parse the response. Verify those separately with an integration test or a controlled end-to-end test. Do not make the container create an order every few seconds to prove it is healthy.

**Key points**
- Docker does not restart a live but unhealthy container.
- Published ports remain reachable independently of the health status.
- Keep frequent readiness checks separate from business transaction tests.

## Putting It All Together

For a single-host deployment, make the release sequence explicit: start a container, wait with a deadline, inspect failures, then admit traffic. On shutdown, remove traffic first and let Docker signal the JVM. These are separate steps because the engine cannot infer when a client should start or stop using the instance.

```mermaid
flowchart LR
    A["Start orders-api"] --> B["Wait for healthy"]
    B -->|"Pass"| C["Admit traffic"]
    B -->|"Deadline or exit"| D["Inspect state and logs"]
    C --> E["Remove from routing"]
    E --> F["Stop with 45 seconds"]
    F --> G["Inspect final state"]
```
1. **Start orders-api** creates the container, starts Java, and enables the image's check.
2. **Wait for healthy** polls Docker's stored result with a deadline, rather than assuming container start means readiness.
3. On a pass, **Admit traffic** makes the instance available to clients. The release system or operator owns that step.
4. On a deadline or exit, **Inspect state and logs** keeps the instance out of rotation and preserves evidence for diagnosis.
5. Before replacing a serving instance, **Remove from routing** prevents the proxy from selecting it for new requests.
6. **Stop with 45 seconds** lets Docker send `SIGTERM` and gives Java a bounded window to exit.
7. **Inspect final state** checks whether the shutdown completed or needs investigation before you remove the container.

Build the executable jar and image, then publish the service only on the host loopback interface for this exercise. `--init` is not needed for this example; Java is the main process and the application does not manage child processes. Keep the container after it stops so you can inspect it.

```bash
mvn package
docker build --tag orders-api:local .
docker run --detach --name orders-api \
  --publish 127.0.0.1:8080:8080 \
  --restart=on-failure:3 \
  orders-api:local
```

Use a bounded release check like the one below on a runner with GNU `timeout`. It reads process state and health in one inspection, will not pass after the deadline, and attempts bounded diagnostics on failure. A successful exit permits a routing change; it does not make that change.

```bash
#!/usr/bin/env bash
set -euo pipefail

container=orders-api
deadline=$((SECONDS + 90))
format='{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}'

while (( SECONDS < deadline )); do
  if ! snapshot=$(timeout --kill-after=1s 3s docker inspect --format "$format" "$container"); then
    break
  fi
  read -r state health <<< "$snapshot"
  if [[ $state == exited || $state == dead || $health == none ]]; then
    break
  fi
  if [[ $state == running && $health == healthy ]] && (( SECONDS < deadline )); then
    exit 0
  fi
  sleep 2
done

timeout --kill-after=1s 3s docker inspect --format '{{json .State}}' "$container" >&2 || true
timeout --kill-after=1s 3s docker logs --tail 50 "$container" >&2 || true
exit 1
```

Now exercise the stop path while the app is serving a request and watch the application log and the event stream. For this local exercise there is no proxy to update. In a deployment, remove the instance from routing before running the stop command.

```bash
docker stop --timeout 45 orders-api
docker inspect --format \
  'status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' \
  orders-api
docker logs --tail 50 orders-api
```

Test a quiet stop and confirm in the application logs that Java began orderly shutdown. Start the container again with `docker start orders-api`, wait for readiness, then stop it while a controlled slow request is in progress. Verify that the client receives the complete expected response. If Java runs out of time, investigate the slow request or cleanup before simply extending the deadline.

**Key points**
- Give readiness waits a deadline and retain diagnostics when they fail.
- Treat a passing check as permission to admit traffic, not as the act of routing it.
- Validate graceful shutdown with work in progress, not just an idle JVM.
