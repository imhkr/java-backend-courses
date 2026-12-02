# Graceful Shutdown

Your billing service takes eight seconds to generate a month-end preview. During a rollout, the deployment replaces a running copy of the service four seconds into a preview. The customer gets a broken connection instead of the result.

Giving the process more time helps that customer, but it creates another problem if the old copy keeps taking requests. A preview accepted near the end of the wait can still be running when the process is killed. The service needs to stop taking new work before it waits for old work.

After the change, the old copy stops accepting new connections, and the preview it was already processing gets time to finish. The deployment also removes the old copy from routing. Those two actions happen in different places, so you budget for the time it takes them to agree.

You verify the change by sending a real termination signal while the preview is running. You watch the original client receive its response, check what happens to a fresh connection, and repeat with too little time to see how the service fails.

**Graceful shutdown is the orderly stop of a service that stops admitting new work, gives work already in progress a bounded chance to finish, and then releases the resources it was using.**

## Stop Admission, Then Drain

An *in-flight request* is one the server has begun processing but has not finished. *Draining* means letting those requests finish after the server begins closing admission. A request sitting in an upstream proxy queue is not in flight at Tomcat, the HTTP server embedded in this application. Tomcat cannot preserve work it has not received.

There are two decisions. The router decides where to send the next request. The server decides whether to accept it. Removing a copy from routing does not finish its active requests, and closing its listener does not instantly update every router. You need both actions. The diagram shows the local server’s part of the shutdown.

```mermaid
flowchart LR
    Signal["Stop signal"] --> Gate["Close admission"]
    Gate -->|in-flight request| Drain["Drain active previews"]
    Gate -->|fresh connection after closure| Refuse["No new work here"]
    Drain -->|finishes in time| Reply["Write response"]
    Drain -->|wait expires| Stop["Stop server"]
    Reply --> Stop
```

1. **Stop signal** starts the process shutdown. In this lesson you send `SIGTERM`, an operating-system signal that asks the process to terminate.
2. **Close admission** makes Tomcat stop accepting new connections as shutdown begins. A connection attempt that races this transition can behave differently from one made after closure.
3. The **in-flight request** branch goes to **Drain active previews**. Tomcat gives the preview that it is already processing a chance to finish.
4. A **fresh connection after closure** goes to **No new work here**. Because Tomcat closes admission at the network level, the client should not count on getting an HTTP `503` response.
5. If the preview **finishes in time**, Tomcat can **Write response**. Once active requests have drained, shutdown proceeds to **Stop server**.
6. If the **wait expires**, shutdown proceeds to **Stop server** without waiting for the preview to finish. The original client can lose its response.

The wait is a trade-off. It protects useful work, but the old copy keeps consuming memory and can keep using database connections while it drains. A longer wait also slows replacement when many copies are stopping. Set it from request deadlines and measured shutdown behavior, not from the assumption that every request deserves unlimited time.

An orderly stop also depends on the kind of termination. `SIGTERM` gives the Java process a chance to execute shutdown code. `SIGKILL` forces termination and gives it no such chance. A process or machine crash is likewise not a shutdown sequence you can rely on.

**Key points**
- Routing removal and server admission are separate controls.
- Draining covers work the server is already processing, not work still queued elsewhere.
- A shutdown wait is a deadline for giving work a chance, not a promise that it finishes.

## Build a Shutdown You Can Watch

The sample is a Spring MVC application with one slow HTTP endpoint. It does no database work and makes no remote calls, so a failed preview cannot be confused with an external dependency failure. Actuator, Boot’s operational endpoint module, supplies a readiness endpoint. *Readiness* answers whether this copy should receive traffic.

Start with `pom.xml`:

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>shutdown-demo</artifactId>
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
            <artifactId>spring-boot-starter-actuator</artifactId>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

Put the three Java files in `src/main/java/com/example/shutdown`. `ShutdownApplication.java` starts Boot and lets it discover the controller and service in the same package.

```java
package com.example.shutdown;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ShutdownApplication {

    public static void main(String[] args) {
        SpringApplication.run(ShutdownApplication.class, args);
    }
}
```

`PreviewService.java` logs when work begins and when it finishes. The delay is a test instrument: unlike a large export, it takes predictable time without requiring a data set. Do not add sleeps to production request handlers to create time for shutdown.

```java
package com.example.shutdown;

import java.time.Duration;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

@Service
public class PreviewService {

    private static final Logger logger = LoggerFactory.getLogger(PreviewService.class);

    public String render() throws InterruptedException {
        logger.info("Preview started");
        Thread.sleep(Duration.ofSeconds(8)); // Creates a repeatable in-flight request.
        logger.info("Preview finished");
        return "month-end preview\n";
    }
}
```

`PreviewController.java` gets the service through its constructor. It does not acknowledge the request and then start the work. The HTTP request stays open until `render()` returns and Spring MVC writes the response.

```java
package com.example.shutdown;

import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class PreviewController {

    private final PreviewService previews;

    public PreviewController(PreviewService previews) {
        this.previews = previews;
    }

    @GetMapping(value = "/previews/month-end", produces = MediaType.TEXT_PLAIN_VALUE)
    public String getPreview() throws InterruptedException {
        return previews.render(); // Finish the work before responding.
    }
}
```

```mermaid
flowchart LR
    Client["Preview client"] --> Tomcat["Tomcat"]
    Tomcat --> Controller["PreviewController"]
    Controller --> Service["PreviewService"]
    Service -->|after eight seconds| Controller
    Controller -->|response body| Tomcat
    Tomcat -->|HTTP response| Client
```

1. **Preview client** opens a connection to **Tomcat** and requests the month-end preview.
2. **Tomcat** dispatches the request through Spring MVC to **PreviewController**. It is now active at the server.
3. **PreviewController** calls **PreviewService** on the request thread. It has not returned an HTTP response yet.
4. **PreviewService** returns the result to **PreviewController** after eight seconds. The request stayed in progress during the wait.
5. **PreviewController** supplies the response body. Spring MVC writes it through the HTTP response provided by **Tomcat**.
6. **Tomcat** sends the HTTP response to **Preview client**. The client can verify delivery separately from the service’s `Preview finished` log.

Put the following in `src/main/resources/application.yml`. A *lifecycle phase* is a numeric value Spring uses to group and order lifecycle components. Beans in the same phase do not necessarily start or stop simultaneously. The timeout is for waiting on each shutdown phase, not for the entire Java process. Boot defaults to graceful server shutdown; spelling it out makes the deployment’s intent visible.

```yaml
server:
  shutdown: graceful # Give active HTTP requests time to finish.
spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
management:
  endpoint:
    health:
      probes:
        enabled: true
```

The wrong setting when you intend to drain HTTP requests is `immediate`. Adding a longer lifecycle timeout does not restore the graceful web-server step you disabled.

```yaml
server:
  shutdown: immediate # Skips the graceful web-server drain.
```

Build the application with Java 25:

```bash
mvn package
```

**Key points**
- Keep a repeatable in-flight request in your shutdown test.
- `server.shutdown` controls whether the HTTP server drains; the phase timeout controls how long Spring waits.
- The `Preview finished` log marks the end of rendering; check the original client to verify that the complete response arrived.

## Under the Hood

The shutdown path is assembled at startup. `ServletWebServerApplicationContext.onRefresh()` creates the embedded `TomcatWebServer` without leaving its connectors open for traffic. A Tomcat `Connector` is the server component that handles network connections for an HTTP endpoint. During `finishRefresh()`, after eager singleton beans have been created, `WebServerStartStopLifecycle` starts the web server and its connectors begin listening. A singleton bean is one shared object managed by the application context.

Boot registers two lifecycle objects for the same web server: `WebServerGracefulShutdownLifecycle` requests the drain, and `WebServerStartStopLifecycle` starts the server and later stops it. Separating them lets Boot stop admission and wait for requests before it tears down the server. It also keeps ordinary application resources available during the drain instead of destroying them when the signal first arrives.

The normal completion path looks like this:

```mermaid
sequenceDiagram
    participant Hook as JVM hook
    participant Ctx as Boot context
    participant Phase as Lifecycle processor
    participant Web as Web lifecycles
    participant Server as Tomcat
    Hook->>Ctx: Close context
    Ctx->>Ctx: Refuse traffic and publish close
    Ctx->>Phase: Stop lifecycle beans
    Phase->>Web: Start graceful stop
    Web->>Server: Start drain
    Server->>Server: Pause and watch requests
    Server-->>Web: Drain callback
    Web-->>Phase: Count stop complete
    Phase->>Web: Stop server in later phase
    Web->>Server: Stop Tomcat
    Phase-->>Ctx: Lifecycle stop returns
    Ctx->>Ctx: Destroy singletons
```

1. **JVM hook → Boot context:** On a normal `SIGTERM`, the JVM runs the shutdown hooks registered with it. Boot’s `SpringApplicationShutdownHook` closes the `ConfigurableApplicationContext` through `close()`. The signal does not call the controller or stop individual beans directly.
2. **Boot context → Boot context:** At the start of close, the servlet context publishes `ReadinessState.REFUSING_TRAFFIC`. `AbstractApplicationContext.doClose()` publishes `ContextClosedEvent` before lifecycle shutdown. Readiness expresses the application’s state; neither event waits for a proxy to update its routes.
3. **Boot context → Lifecycle processor:** The context calls `onClose()` on `DefaultLifecycleProcessor`. The processor collects lifecycle beans by name and groups them by phase. It stops higher phases before lower ones, while respecting explicit bean dependency ordering. That ordering lets the web server drain while components it still needs remain available.
4. **Lifecycle processor → Web lifecycles:** The processor calls `WebServerGracefulShutdownLifecycle.stop(Runnable)`. This callback-based stop method comes from `SmartLifecycle`, Spring’s interface for components that need ordered startup and shutdown. It allows the shutdown work to continue after the stop method itself returns.
5. **Web lifecycles → Tomcat:** The graceful lifecycle calls `TomcatWebServer.shutDownGracefully(...)`. It passes a `GracefulShutdownCallback` that connects Tomcat’s result to Spring’s lifecycle completion callback.
6. **Tomcat → Tomcat:** Tomcat’s Boot shutdown support runs the drain on a separate thread. It pauses connectors and asks their protocol handlers to close the listening sockets for graceful shutdown. It checks for active requests while existing request threads can keep running. It does not scan all Java threads for work started by those requests.
7. **Tomcat → Web lifecycles:** When the drain completes on this path, Tomcat calls the callback. That is a server-side completion signal, not evidence that every client consumed its response.
8. **Web lifecycles → Lifecycle processor:** The lifecycle invokes Spring’s callback. The processor uses a `CountDownLatch`, a counter that lets a waiting thread resume when outstanding callbacks have arrived, to coordinate completion of the phase. The hook thread can wait without occupying a Tomcat request thread.
9. **Lifecycle processor → Web lifecycles:** Once the graceful phase is done, the processor reaches the later stop phase for `WebServerStartStopLifecycle`. This is a different operation from the request to drain.
10. **Web lifecycles → Tomcat:** `WebServerStartStopLifecycle.stop()` calls the web server’s `stop()`. Now the server itself is stopped, rather than just closing admission.
11. **Lifecycle processor → Boot context:** After it processes the shutdown phases, the processor returns control to the context. Other lifecycle-managed components can have stop work of their own.
12. **Boot context → Boot context:** The context destroys its singleton beans and runs their destruction callbacks. A callback that closes a database connection pool belongs here, not at the moment the application first announces that it is refusing traffic.

If the phase wait expires before the callback arrives, the processor can move on without a successful drain. The timeout does not interrupt an arbitrary bean method. A component that blocks inside `stop(Runnable)` before returning, or a destruction callback that never returns, can still hold up process termination. This is why the platform needs its own deadline and why your shutdown code should not do unbounded I/O.

### See It Yourself

Run this on a machine with port `8080` free. Save it as `shutdown-check.sh` and run it with Bash. The script waits for `Preview started` before sending `SIGTERM`, so it tests an active request instead of hoping one is active.

```bash
log_file=$(mktemp)
trap 'rm -f "$log_file"' EXIT

java -jar target/shutdown-demo-0.0.1-SNAPSHOT.jar "$@" >"$log_file" 2>&1 &
app_pid=$!

until curl -fsS --max-time 1 \
    http://127.0.0.1:8080/actuator/health/readiness >/dev/null 2>&1; do
    if ! kill -0 "$app_pid" 2>/dev/null; then
        cat "$log_file"
        exit 1
    fi
    sleep 0.2
done

curl -fsS --max-time 25 http://127.0.0.1:8080/previews/month-end &
request_pid=$!

until grep -q 'Preview started' "$log_file"; do
    if ! kill -0 "$request_pid" 2>/dev/null; then
        kill -TERM "$app_pid"
        wait "$app_pid" || true
        cat "$log_file"
        exit 1
    fi
    sleep 0.1
done

kill -TERM "$app_pid" # The first request is already in the handler.
sleep 1
curl -sS -i --max-time 2 \
    http://127.0.0.1:8080/actuator/health/readiness || true

request_status=0
wait "$request_pid" || request_status=$?
wait "$app_pid" || true
cat "$log_file"
printf 'Preview curl exit status: %s\n' "$request_status"
exit "$request_status"
```

```bash
bash shutdown-check.sh
bash shutdown-check.sh --spring.lifecycle.timeout-per-shutdown-phase=3s
```

In the first run, look for the preview body and compare the `Preview started` and `Preview finished` timestamps with Tomcat’s graceful shutdown messages. The second `curl` opens a fresh connection; it is an observation, not an assertion about the exact network error. In the shorter run, the web drain has less time than the preview needs. Watch the phase timeout and compare the first client’s result. If you prefer a debugger, set breakpoints in `AbstractApplicationContext.doClose()` and `TomcatWebServer.shutDownGracefully(...)`. Use the breakpoints to inspect call order, not to measure timing: suspending threads changes how much work can finish before a deadline.

**Key points**
- Boot wires the lifecycle objects at startup; closing the context invokes them at shutdown.
- The drain thread watches active requests while request threads continue their work, then reports completion once they have finished.
- The phase timeout bounds the callback wait, not arbitrary stop code or the whole process.

## Budget for Kubernetes and Load

A Kubernetes *Pod* is the unit that runs the container. A *Service* gives clients a stable address for a set of Pods. Kubernetes tracks the Pods that back a Service in *EndpointSlices*, which contain endpoint addresses and conditions used for routing. When a Pod starts terminating, routing updates and container shutdown proceed independently.

A `preStop` hook is an action the kubelet, the node agent, runs before asking the container to stop. A short sleep here buys time for routing changes to spread before Java receives the stop signal. It is not an acknowledgement from an ingress proxy or external load balancer, and it uses time from the same Pod termination budget as the Java process.

```mermaid
flowchart LR
    Delete["Pod deletion"] --> Slice["EndpointSlice marks terminating"]
    Slice --> Route["Routers update destinations"]
    Delete --> Clock["Pod grace clock starts"]
    Clock --> Hook["Run preStop"]
    Hook --> Term["Send stop signal to Java"]
    Term --> Boot["Boot drains and exits"]
    Clock -->|deadline if still running| Force["Force termination"]
```

1. **Pod deletion** starts two paths. The control plane updates endpoint information, while the kubelet starts the local stop procedure. Neither path waits for the other to finish.
2. **EndpointSlice marks terminating** sets the endpoint’s `terminating` condition to `true`. For the Service shown here, `ready` becomes `false`; a Service with `publishNotReadyAddresses: true` is an exception. **Routers update destinations** as they observe the change and apply their routing policies; that update is not instantaneous across all routing layers.
3. **Pod grace clock starts** before **Run preStop**. The time spent in the hook is already part of the time the platform allows for termination.
4. Once **Run preStop** returns, **Send stop signal to Java** asks the container process to stop. The image below runs Java directly so that a shell wrapper does not have to forward the signal.
5. **Boot drains and exits** if it gets enough time. **Routers update destinations** can still be in progress as Boot starts closing admission; this is the race the hook is meant to reduce.
6. If the **deadline** arrives and the process is **still running**, **Force termination** ends it. No further Java cleanup is guaranteed.

A common mistake is setting a ten-second Pod deadline while leaving a five-second `preStop` hook and a 20-second Spring phase wait. This Deployment excerpt changes only the outer deadline. It leaves roughly five seconds for the entire application stop, so the platform can kill Java before Spring finishes waiting.

```yaml
spec:
  template:
    spec:
      terminationGracePeriodSeconds: 10 # Too short for the hook and drain.
```

For this example, start with 60 seconds: five seconds for routing propagation, up to 20 seconds for the web drain, 20 seconds for remaining stop and destruction work, and 15 seconds of margin. Only the hook duration, Spring phase wait, and Pod deadline are configured timers. The cleanup allowance and margin are planning numbers to validate under load. If several lifecycle phases consume their full wait, they can add up; the 20-second phase setting is not a shared pool of time.

Use an exec-form `ENTRYPOINT` so Java is the container’s main process. A shell wrapper that stays in front of Java and fails to forward the signal can make the shutdown work locally but never run in the container.

```dockerfile
FROM eclipse-temurin:25-jre
COPY target/shutdown-demo-0.0.1-SNAPSHOT.jar /app.jar
# Run Java directly so it receives the container stop signal.
ENTRYPOINT ["java", "-jar", "/app.jar"]
```

The `deployment.yml` below runs two copies and exposes them through a Service. The readiness probe runs on the same port as preview traffic. The `preStop` sleep is a Kubernetes lifecycle action; the container does not need a shell to run it.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: shutdown-demo
spec:
  replicas: 2
  selector:
    matchLabels:
      app: shutdown-demo
  template:
    metadata:
      labels:
        app: shutdown-demo
    spec:
      terminationGracePeriodSeconds: 60 # Includes the hook and all Java cleanup.
      containers:
        - name: app
          image: shutdown-demo:0.0.1
          ports:
            - name: http
              containerPort: 8080
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: http
            periodSeconds: 2
          lifecycle:
            preStop:
              sleep:
                seconds: 5
---
apiVersion: v1
kind: Service
metadata:
  name: shutdown-demo
spec:
  selector:
    app: shutdown-demo
  ports:
    - port: 8080
      targetPort: http
```

Build the image and make it available on the cluster’s nodes before applying the manifest. If you publish it to a registry, update the manifest with the registry-qualified image name. Watch the EndpointSlices in one terminal, then restart the Deployment in another while requests are running through the normal client route.

```bash
docker build -t shutdown-demo:0.0.1 .
kubectl apply -f deployment.yml
kubectl get endpointslices \
  -l kubernetes.io/service-name=shutdown-demo --watch
```

```bash
kubectl rollout restart deployment/shutdown-demo
kubectl rollout status deployment/shutdown-demo
```

Measure at normal peak concurrency, not only with the eight-second sample. A preview that normally takes eight seconds may spend longer than that just waiting to borrow a database connection under load. Bound those dependency waits and make sure the remaining replicas can carry the traffic moved off the terminating Pod. Otherwise an old Pod can drain correctly while the rollout still overloads the Pods left serving.

**Key points**
- Routing convergence and application shutdown run independently.
- The Pod termination budget includes `preStop`, every application stop phase, and cleanup.
- Measure client failures and remaining capacity during a rollout, not just the exiting Pod’s logs.

## What Graceful Shutdown Is NOT

### A guarantee for work that left the request

This optional controller returns `202 Accepted`, which tells the caller the request was accepted for processing, not that processing finished. The work runs through `CompletableFuture` on a different executor from the request. Tomcat can see the HTTP request finish without knowing that the preview is still running. The profile keeps this counterexample out of the normal lab run.

```java
package com.example.shutdown;

import java.util.concurrent.CompletableFuture;

import org.springframework.context.annotation.Profile;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

@Profile("unsafe-preview")
@RestController
public class UnsafePreviewController {

    private final PreviewService previews;

    public UnsafePreviewController(PreviewService previews) {
        this.previews = previews;
    }

    @PostMapping("/preview-jobs")
    public ResponseEntity<Void> startPreview() {
        CompletableFuture.runAsync(() -> { // Not tracked by the HTTP drain.
            try {
                previews.render();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        });
        return ResponseEntity.accepted().build();
    }
}
```

For a small preview, use `PreviewController`: its response reflects work done in the request. If the product needs asynchronous acceptance, persist the job before returning `202` and arrange for a worker to resume outstanding jobs after a restart. Giving an in-memory task an extra few seconds is not a substitute for persisting it.

### Proof that a lost response means nothing changed

The sample preview is read-only. Consider a different endpoint that creates a billing export. It can commit the export record before the HTTP response reaches the caller. If the connection drops, the caller cannot tell whether it should try again. An *idempotency key* is a stable identifier that lets the service recognize repeated attempts at the same logical operation.

```mermaid
flowchart LR
    Submit["Submit export with key"] --> Commit["Commit export record"]
    Commit --> Lost["Response lost"]
    Lost --> Retry["Retry with same key"]
    Retry --> Existing["Return existing export"]
```

1. **Submit export with key** gives the service an identifier for this logical export, not just for this network attempt.
2. **Commit export record** records the export and its key together, so the decision survives process loss.
3. **Response lost** leaves the caller uncertain, even though the record exists.
4. **Retry with same key** gives a surviving replica a way to look up the first attempt.
5. **Return existing export** answers the retry without creating a duplicate. The database must enforce key uniqueness so two concurrent attempts cannot both create the export.

A successful drain reduces the chances of this failure but cannot eliminate it. Do not use transport failure as evidence that a write did not happen.

### A way to finish an unbounded response

An event stream can remain open for as long as the client is interested in updates. Waiting for such a request to finish naturally can consume the entire drain window. If your endpoint streams events, design for disconnect and reconnect. When missing events matter, give the client a resume position, such as the identifier of the last event it received, and keep enough history to replay from it.

The right behavior for an eight-second preview is to finish it. The right behavior for an indefinite stream is to let the client resume elsewhere. Increasing the phase timeout does not turn one kind of workload into the other.

**Key points**
- Tomcat drains HTTP requests, not every task an HTTP request started.
- A lost response can follow a successful database commit.
- Long-lived streams need a reconnection design, not an indefinite shutdown wait.

## Putting It All Together

Test three outcomes before trusting the configuration. An already active preview should finish within the normal budget. A fresh request through the normal routing path should reach a surviving copy once the route has updated. A preview that outlasts an intentionally short budget should fail in a way you can detect and explain. The last check tells you whether your monitoring distinguishes a clean drain from a process that disappears.

```mermaid
flowchart TD
    Run["Rehearse under load"] --> Active["Active preview succeeds"]
    Active -->|no| Timing["Check signal and deadlines"]
    Active -->|yes| New["Fresh traffic reaches survivors"]
    New -->|no| Routing["Check routes and spare capacity"]
    New -->|yes| Short["Short budget failure is visible"]
    Short -->|no| Evidence["Improve shutdown evidence"]
    Short -->|yes| Release["Keep the measured budget"]
```

1. **Rehearse under load** starts requests before terminating one copy. Record client results and collect application and platform logs before the Pod disappears.
2. **Active preview succeeds** tests whether an already accepted request can finish. If not, **Check signal and deadlines**: verify that Java receives the signal, find when the web drain begins, and compare the remaining platform time with the active request’s time.
3. If the active preview succeeds, test whether **Fresh traffic reaches survivors**. If not, **Check routes and spare capacity**: distinguish attempts that still target the old Pod from attempts that reach a healthy but overloaded one.
4. If both normal checks pass, verify **Short budget failure is visible**. Run the deliberately shortened experiment in a test environment. If you cannot distinguish it from a normal shutdown, **Improve shutdown evidence** by correlating signal timing, phase timeout messages, process exits, and client errors.
5. When the forced failure is visible and the normal rehearsal passes, **Keep the measured budget**. Repeat the rehearsal when request deadlines, lifecycle components, or routing layers change.

The useful result is not that every deployment has zero client errors. It is that you know which work can finish, which work must be retried or resumed, and which deadline ended the wait. That makes a failed rollout diagnosable instead of leaving you to guess whether the problem was signal delivery, traffic routing, or an application that took too long to stop.

**Key points**
- Rehearse a real signal with a request already in flight.
- Verify old and new traffic separately through the routes clients actually use.
- Keep enough evidence to distinguish a clean drain, a Spring phase timeout, and forced termination.
