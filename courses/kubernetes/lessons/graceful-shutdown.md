# Graceful Shutdown

At 14:03, you deploy a new version of a Java order service. The old instance is still answering a request when Kubernetes deletes its Pod, the unit that runs its containers. The caller gets a connection reset. It cannot tell whether the order was saved.

Spring Boot can wait for active HTTP requests before it closes the server. But that does not stop a gateway from sending the old Pod another request. The gateway learns where to send traffic on its own schedule, and it may already have a connection to that Pod.

You change two things. First, you give routing updates a measured head start before signaling Java. Then you give the server enough time to finish requests it already accepted. You test both with a caller that connects directly to the Pod and a caller that goes through the production gateway.

One more thing stays true after the change: a Pod can still disappear after saving an order but before sending the response. You make retries safe with a request key that lets the service recognize an operation it has already applied.

**Graceful shutdown is a bounded sequence that withdraws an instance from routing, finishes accepted work where possible, and releases resources before its shutdown deadline.**

## Two Clocks Start at Deletion

A Service gives callers a stable address for a changing set of Pods. Kubernetes publishes the backing network addresses and their conditions in API objects called EndpointSlices. A routing component, such as a gateway or a node's Service proxy, uses those updates to decide where new traffic goes.

When you delete a Pod with a grace period, Kubernetes records that the Pod is terminating. The kubelet, the agent running on the Pod's node, starts the local shutdown sequence. Independently, the EndpointSlice controller updates the endpoint. There is no handshake that says, “Every router has stopped using this Pod; it is now safe to stop Java.”

```mermaid
flowchart LR
    Delete["Pod deletion"] --> Slice["EndpointSlice update"]
    Slice --> Router["Router applies update"]
    Delete --> Node["Kubelet starts shutdown"]
    Node --> Hook["PreStop wait"]
    Hook --> Boot["Spring Boot drains HTTP"]
```

1. **Pod deletion** starts two independent paths: updating traffic destinations and stopping the container.
2. **EndpointSlice update** marks a published endpoint as terminating and not ready for ordinary routing. The endpoint can remain in the slice during termination.
3. **Router applies update** when the routing component receives and processes the change. That step does not retract requests already sent or necessarily close existing connections.
4. **Kubelet starts shutdown** on the node without waiting for **Router applies update**.
5. **PreStop wait** runs before the stop signal. It gives routing changes a head start while the application is still able to serve.
6. **Spring Boot drains HTTP** after the JVM receives its stop signal. The embedded server stops accepting new work and gives active requests a bounded time to finish.

Call the first interval *routing withdrawal*: making the Pod ineligible for ordinary new traffic. Call the second *application drain*: closing admission and waiting for accepted work. The hook delays the move to application drain; it does not confirm routing withdrawal. The two can overlap, and a sufficiently late router can outlive the hook.

Stopping admission matters under load. If an instance keeps accepting requests as fast as it completes them, its active work may never reach zero. But if you close admission while your gateway still treats the instance as healthy, some callers see failures that could have been avoided. That is why a shutdown design needs both mechanisms.

Readiness describes whether an instance should receive traffic. Liveness describes whether the kubelet should restart a container. A liveness failure is not a way to ask routers to withdraw a Pod. And for normal Pod deletion, you do not need a Java endpoint that flips readiness just to make Kubernetes mark the terminating endpoint not ready.

**Key points**
- Routing withdrawal and application drain are separate operations with no shared completion barrier.
- A `preStop` wait gives routers time to catch up; it does not acknowledge that they have caught up.
- Close admission before waiting for active work, or incoming work can keep the drain from finishing.

## Configure the Drain You Can Measure

Use a service with two requests: a quick health check and a deliberately slow receipt lookup. The lookup has no side effect, so you can interrupt and repeat it while learning. The example uses `spring-boot-starter-webmvc` and Spring Boot's default embedded Tomcat. Build it as an executable JAR named `receipt-service.jar`.

```java
package com.example.receipts;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ReceiptApplication {
    public static void main(String[] args) {
        SpringApplication.run(ReceiptApplication.class, args);
    }
}
```

```java
package com.example.receipts;

import java.time.Duration;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ReceiptController {
    private static final Logger logger = LoggerFactory.getLogger(ReceiptController.class);

    @GetMapping("/healthz")
    public String health() {
        return "ok";
    }

    @GetMapping("/receipts/demo")
    public String receipt() throws InterruptedException {
        logger.info("demo receipt started");
        Thread.sleep(Duration.ofSeconds(12)); // Gives the shutdown test an in-flight request.
        logger.info("demo receipt finished");
        return "receipt-1042";
    }
}
```

`Thread.sleep` holds a request thread in this example. It is a timing fixture, not a model for production request handling. Use a dedicated test endpoint in a disposable environment so a caller cannot fill your production server's request pool by repeatedly requesting a demo receipt.

Set both the shutdown mode and its wait budget explicitly in `src/main/resources/application.yml`. Explicit settings also make the intent visible when you review configuration for another environment.

```yaml
server:
  shutdown: graceful
spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
```

A lifecycle phase is a group of Spring-managed components that Spring starts or stops together. The `20s` setting is the maximum wait for asynchronous stop callbacks **per phase**, not a timer around the entire application shutdown. A web server that drains in two seconds need not use the remaining eighteen.

The JVM needs to receive the container's stop signal. In the following Dockerfile, the JSON form of `ENTRYPOINT` runs Java directly as process ID 1, the initial process in the container. A wrapper script that launches Java without replacing itself can receive the signal and fail to forward it.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/receipt-service.jar app.jar
USER 10001
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

Publish the image to a registry the cluster can pull from and substitute its reference in `deployment.yml`. The native sleep hook runs through the kubelet; the container image does not need a shell or a `sleep` binary for it. The Deployment keeps two copies of the application running, and the Service selects Pods carrying the matching label.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: receipts
spec:
  replicas: 2
  selector:
    matchLabels:
      app: receipts
  template:
    metadata:
      labels:
        app: receipts
    spec:
      terminationGracePeriodSeconds: 40
      containers:
        - name: receipts
          image: registry.example.com/receipts:1.0.0
          ports:
            - name: http
              containerPort: 8080
          readinessProbe:
            httpGet:
              path: /healthz
              port: http
          lifecycle:
            preStop:
              sleep:
                seconds: 5
---
apiVersion: v1
kind: Service
metadata:
  name: receipts
spec:
  selector:
    app: receipts
  ports:
    - name: http
      port: 80
      targetPort: http
```

The health route only confirms that this demo server can answer an HTTP request. A production readiness check should reflect whether the instance can accept useful work, without doing expensive checks on every probe. Neither this readiness probe nor the sleep hook grants extra time after the Pod's grace period.

```mermaid
flowchart LR
    Budget["40-second Pod budget"] --> Wait["5-second PreStop wait"]
    Wait --> Drain["Up to 20 seconds for HTTP phase"]
    Drain --> Spare["Remaining time for teardown"]
```

1. **40-second Pod budget** starts before the `preStop` hook. It covers the hook and the process shutdown.
2. **5-second PreStop wait** spends part of that budget while the service continues to answer requests.
3. **Up to 20 seconds for HTTP phase** starts when Spring stops the graceful web-server lifecycle component. If active requests finish early, Spring can advance early.
4. **Remaining time for teardown** is available for other phases, resource destruction, and process exit. The nominal remainder after a full hook and HTTP wait is fifteen seconds, not a separate reservation.

To build and deploy with the configured image reference, run:

```bash
mvn package
docker build -t registry.example.com/receipts:1.0.0 .
docker push registry.example.com/receipts:1.0.0
kubectl apply -f deployment.yml
kubectl rollout status deployment/receipts
```

These numbers are for the exercise. In production, set a bounded ceiling for accepted work first. If a downstream call can wait sixty seconds, a twenty-second HTTP drain still permits that call to be cut off. Choose the hook from routing observations, and budget for all the stop phases and resource cleanup that matter. Increasing the hook by five seconds without increasing the Pod budget gives Java five fewer seconds to exit.

**Key points**
- Run the JVM directly, or ensure the container's initial process forwards the stop signal.
- The `preStop` hook uses part of `terminationGracePeriodSeconds`.
- `timeout-per-shutdown-phase` is a wait budget for each Spring lifecycle phase, not for the whole JVM.
- Pick timeouts from measured routing behavior and bounded request work, not from the demo values.

## Under the Hood

Start with the line `SpringApplication.run(ReceiptApplication.class, args)`. For this web application, Boot uses a `ServletWebServerApplicationContext`. During context refresh, `onRefresh()` creates the embedded web server but does not open Tomcat's application connector yet. Boot registers a `WebServerStartStopLifecycle` to start and stop the server and a `WebServerGracefulShutdownLifecycle` to request the drain. During `finishRefresh()`, lifecycle startup opens the connector after the singleton beans have been built.

That is the startup work: construct the server and register the components that can stop it later. Request work is different. Tomcat has a connector, the server component that receives network traffic, and runs servlet requests on request-processing threads. A request sleeping in `ReceiptController.receipt()` is occupying one of those threads, not the thread that will close the Spring context.

The example uses the normal Linux container stop signal, `SIGTERM`. Once `preStop` returns, the kubelet asks the container runtime to stop the container. With Java running as process ID 1, the signal reaches the JVM. A normal JVM shutdown runs registered shutdown hooks, which are callbacks that run on threads during JVM exit. Spring Boot's `SpringApplicationShutdownHook` closes the application context. That closure is the entry point to the Spring part of the drain.

```mermaid
sequenceDiagram
    participant R as Runtime
    participant J as JVM
    participant C as Context
    participant L as Lifecycle processor
    participant T as Tomcat
    R->>J: Send TERM
    J->>C: Close via Boot hook
    C->>L: Stop lifecycle beans
    L->>T: Start graceful drain
    T-->>L: Report drain completion
    L->>T: Stop web server
    L-->>C: Return after stop phases
    C-->>J: Finish context close
```

1. **Runtime** sends `SIGTERM` to the **JVM** after the hook returns. The diagram assumes the normal signal path and enough time for a drain.
2. **JVM** runs the Boot hook, which closes the **Context**. Existing request-processing threads can still run during the hook.
3. **Context** calls the **Lifecycle processor** to stop lifecycle beans before destroying the singleton beans they may still need.
4. **Lifecycle processor** invokes the graceful web-server lifecycle bean, which asks **Tomcat** to stop admitting new work and begin draining.
5. **Tomcat** reports completion through the callback when its active request work has drained. That callback lets the **Lifecycle processor** finish waiting for the phase.
6. **Lifecycle processor** invokes the separate web-server stop lifecycle bean, which stops **Tomcat**. This is server shutdown, not the earlier request to wait for active requests.
7. **Lifecycle processor** returns control to the **Context** after the stop phases have run.
8. **Context** destroys its singleton beans and finishes closing, allowing the Boot hook to return to the **JVM**. The JVM can exit when its shutdown hooks have finished.

The **Context** in the diagram uses `AbstractApplicationContext.doClose()`. It publishes a context-closed event, then calls `onClose()` on its lifecycle processor. Normally this is `DefaultLifecycleProcessor`. The processor groups running lifecycle beans by numeric phase and stops higher phases first, the reverse of normal phase startup order. Dependency relationships can also require one bean to stop before another. Boot puts the graceful drain ahead of the actual web server stop.

For a `SmartLifecycle` bean, shutdown can be asynchronous: `stop(Runnable)` receives a callback the bean must run when it has finished. The lifecycle processor tracks outstanding callbacks and waits on a `CountDownLatch` for that phase. A latch is a counter that releases a waiting thread when it reaches zero. The latch lets the context-closing thread wait without blocking the request threads or the server's drain worker from making progress.

`WebServerGracefulShutdownLifecycle` calls `WebServer.shutDownGracefully(...)`. Boot's `TomcatWebServer` delegates the drain to its Tomcat graceful-shutdown implementation. It pauses the connectors and closes their listening sockets where supported, then checks Tomcat's request-processing state on a separate thread. Pausing admission and checking active processing solve different problems: an existing socket is not necessarily running a request, and stopping the listening socket does not mean the last request has finished.

In the example, the demo handler wakes, logs that it finished, and returns the response body. Spring MVC then writes that body to the HTTP response. Tomcat can then observe that the request is no longer active and complete the drain callback. If the phase times out first, the processor stops waiting and continues shutdown; it does not cancel the handler on behalf of the application or guarantee that the response is sent. The later server stop can close outstanding connections. If the Pod deadline expires first, the runtime forcibly kills the process. Neither Spring's remaining phase time nor Java's remaining hooks can extend that deadline.

There is another limit to the phase timeout: it bounds the wait for callbacks, not every line of Java that runs during shutdown. A `stop(Runnable)` implementation that blocks before returning, a synchronous context-closed event listener, or a bean destruction method that waits indefinitely can consume the Pod's remaining time. Any component you add to the shutdown path needs its own bounded wait.

### See It Yourself

Temporarily add these log levels to `application.yml` in the test image. Tomcat shutdown logs show the drain boundary; lifecycle processor logs show the phase ordering and what Spring is waiting for.

```yaml
logging:
  level:
    org.springframework.boot.tomcat: DEBUG
    org.springframework.context.support.DefaultLifecycleProcessor: TRACE
```

Use a specific Pod for the test so the Service cannot quietly send the request to the other replica. In a terminal, select a ready Pod and forward its HTTP port. In a second terminal, follow the same Pod's timestamped logs.

```bash
kubectl get pods -l app=receipts
kubectl port-forward pod/<pod-name> 8080:8080
```

```bash
kubectl logs -f --timestamps pod/<pod-name>
```

Start the request in a third terminal. After the `demo receipt started` line appears, delete that Pod promptly in a fourth terminal. If you delete after the request has already returned, you have tested idle shutdown, not drain.

```bash
curl --fail-with-body http://localhost:8080/receipts/demo
```

```bash
kubectl delete pod <pod-name> --wait=false
```

You want to see the drain start after deletion and the demo request finish after the drain starts. The caller should receive `receipt-1042`. If the port-forward closes before the response arrives, repeat with an in-cluster client calling the Pod IP: the port-forward is another connection that can fail, so its failure alone does not identify what Tomcat did. For routing evidence, separately watch `kubectl get endpointslice -l kubernetes.io/service-name=receipts -o yaml --watch` while sending requests through the actual gateway. The two tests answer different questions.

**Key points**
- Boot registers the web server's lifecycle at startup; the JVM shutdown hook initiates context closure at termination.
- Spring attempts the HTTP drain before stopping Tomcat and entering singleton destruction. Shutdown can continue with requests still active if the drain phase wait expires.
- The lifecycle phase wait lets request threads and the drain worker progress independently of the closing thread.
- A phase timeout advances shutdown; a forced kill ends it without waiting for Java.

## Budget for Load and Partial Failure

One slow receipt demonstrates the order of events, but not the time a busy Pod takes to drain. Under load, a request may already be waiting for a database connection when the signal arrives. Its remaining work includes both that wait and the query. A request with retries can also spend part of its remaining time sleeping between attempts. You need bounds on the entire accepted operation, not just on an individual attempt.

```mermaid
flowchart TD
    Test["Delete a loaded Pod"] --> Client["Record caller outcomes"]
    Test --> Route["Watch gateway traffic"]
    Test --> Exit["Measure process exit"]
    Client --> Decide["Adjust the failing budget or behavior"]
    Route --> Decide
    Exit --> Decide
```

1. **Delete a loaded Pod** while it has representative active requests, including slow ones. Keep the normal traffic path in the test.
2. **Record caller outcomes** so you know whether an accepted request returned successfully, timed out, or lost its connection.
3. **Watch gateway traffic** to see when the last new request goes to the terminating Pod. An EndpointSlice update is a useful timestamp, but not a substitute for observing that traffic.
4. **Measure process exit** to distinguish slow routing from a JVM that takes too long to finish its own shutdown.
5. **Adjust the failing budget or behavior** using all three observations. Late routing calls for inspecting propagation and connection reuse; long drains call for bounding work; long teardown calls for inspecting the resource that delays exit.

A gateway can reuse connections to backends. For HTTP/2, more than one logical request can share a connection at the same time. Test with the gateway's normal connection pool and protocol, not only with a fresh `curl` connection for every request. If a gateway still chooses a terminating backend over an existing connection, tuning the new-connection path alone will miss the failure.

A Pod that receives less traffic is not necessarily a service that has more capacity. During a busy rollout, requests shift to the remaining ready replicas while terminating replicas may still consume database connections, CPU, or memory. Check that the surviving replicas have room to take the shifted load. Check the database too: old and new replicas can briefly hold connections at the same time. A longer drain may help existing callers while increasing overlap and slowing replacement.

### Wrong: spend more time than the Pod has

The following fragment is valid configuration but a bad budget. The timer starts before the hook, so an eight-second Pod grace period cannot accommodate a thirty-second hook and a meaningful Java drain.

```yaml
spec:
  terminationGracePeriodSeconds: 8
  containers:
    - name: receipts
      image: registry.example.com/receipts:1.0.0
      lifecycle:
        preStop:
          sleep:
            seconds: 30 # Wrong: the hook alone exceeds the Pod budget.
```

Do not budget against any emergency extension the kubelet may give to an unfinished hook. It is not additional application drain time you can count on.

### Right: reserve time for the process to exit

This fragment shows the same settings from the runnable example. With the `20s` HTTP phase cap, there is nominally fifteen seconds left when the full hook and HTTP phase are used. You still need to verify that other phases and destruction fit.

```yaml
spec:
  terminationGracePeriodSeconds: 40 # Includes the hook, drain, and JVM exit.
  containers:
    - name: receipts
      image: registry.example.com/receipts:1.0.0
      lifecycle:
        preStop:
          sleep:
            seconds: 5 # A measured routing allowance in production.
```

Measure when deletion begins, when the gateway stops sending new requests, when the application reports drain start and finish, and when the container exits. Correlate those events by Pod and request ID. Watch active requests, gateway connection errors, and container exit information. For example, exit code `137` indicates a process killed by `SIGKILL` under the usual exit-code convention; it does not tell you whether the cause was an expired grace period or a memory limit. Check container termination reasons and node events before changing a timeout.

Pay special attention to long-lived responses, such as event streams. An open stream might not finish on its own inside any reasonable rollout window. Define how the server ends a stream and how the caller reconnects and resumes. Do not increase every Pod's grace period to match an unbounded stream.

**Key points**
- Bound queueing, dependency waits, and retries as part of the work a Pod may need to finish.
- Measure router withdrawal and process exit separately under representative load.
- More drain time can mean more resource overlap between old and new replicas.
- Give long-lived connections a reconnect plan instead of an unbounded shutdown wait.

## What Graceful Shutdown Is NOT

```mermaid
flowchart LR
    Drain["HTTP drain"] --> Admission["Fewer interrupted requests"]
    Drain -.-> Commit["Safe replay is separate"]
    Drain -.-> Work["Worker stop is separate"]
    Drain -.-> Node["Forced loss is separate"]
```

1. **HTTP drain** protects accepted HTTP work during an orderly container stop.
2. **Fewer interrupted requests** is what it can deliver: callers have more opportunity to receive responses before the server stops.
3. **Safe replay is separate** because saving a change and returning its response are not a single operation.
4. **Worker stop is separate** because work a background thread accepts is not necessarily visible to Tomcat.
5. **Forced loss is separate** because node failure or a forced process kill can bypass the drain altogether.

### Not an exactly-once guarantee

Consider `POST /orders`. If PostgreSQL commits the order and the client loses the connection before receiving the response, the client cannot infer the result from the network error. A retry that uses a new identity for the same operation can create another order. This failure can happen even when your shutdown completed as designed.

Use an *idempotency key*, a stable identifier the caller supplies again when retrying the same operation. Scope the key to the caller and operation. Keep the order write and the recorded result in the same database transaction. This table holds the request fingerprint and the result the application can return on a later retry.

```sql
CREATE TABLE order_requests (
    customer_id bigint NOT NULL,
    request_key uuid NOT NULL,
    request_hash bytea NOT NULL,
    order_id bigint,
    PRIMARY KEY (customer_id, request_key)
);

INSERT INTO order_requests (customer_id, request_key, request_hash)
VALUES ($1, $2, $3)
ON CONFLICT (customer_id, request_key) DO NOTHING
RETURNING request_key;
```

The insert is a parameterized statement for use inside the order transaction. If it returns a key, that transaction creates the order, updates `order_id` in the same record, and commits. If it returns no key, under PostgreSQL's default read-committed isolation the application can read the existing record in a subsequent statement. Reject reuse of the key with a different request hash; otherwise return the recorded result. Keep the key long enough to cover your retry policy. This protects the database write, not side effects in a separate system that does not share the transaction.

### Not a drain for every worker

Tomcat knows about servlet requests. It does not know whether an executor task submitted by a completed request has finished sending an invoice. A background consumer needs a separate stop sequence: stop taking new work, let active work finish up to a deadline, then close the dependencies it uses. For a queue consumer, unfinished work needs to remain recoverable from the queue rather than existing only in a thread's memory.

For non-durable background work that you intentionally want to finish on shutdown, a dedicated Spring-managed executor can wait for already submitted tasks. This bean is an example for short, bounded tasks, not a replacement for a durable queue.

```java
package com.example.receipts;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;

@Configuration(proxyBeanMethods = false)
public class ReceiptExecutorConfiguration {
    @Bean
    public ThreadPoolTaskExecutor receiptExecutor() {
        var executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(2);
        executor.setMaxPoolSize(2);
        executor.setQueueCapacity(4);
        executor.setWaitForTasksToCompleteOnShutdown(true);
        executor.setAwaitTerminationSeconds(5);
        return executor;
    }
}
```

The executor can run queued tasks during shutdown. The five-second wait limits how long executor destruction waits; it does not impose a deadline on an individual task or cancel a running task when the wait expires. Stop the producers of that work separately, bound each task's dependency calls, and include this wait in the Pod budget. If a task must survive sudden process loss, persist it before acknowledging the request.

### Not protection from forced loss

A node can fail before it runs the hook. A container can be killed for exceeding its memory limit. In either case there may be no time to finish an HTTP response, commit a final status, or flush an in-memory buffer. Force-deleting a Pod is not a realistic test of the graceful path either: it can remove the Pod from the API without waiting for confirmation that the process stopped.

Design for both forms of disappearance. Use the drain to reduce errors during planned changes. Use durable work, safe replay, and recovery procedures for the cases where no shutdown code gets to run.

**Key points**
- A successful commit and a lost response can occur in the same request.
- Workers need their own admission, completion, and recovery rules.
- Shutdown callbacks cannot protect work from a forced kill or a failed node.

## Putting It All Together

Treat shutdown as a behavior you verify, not a flag you enable. First, prove that a specific Pod can finish an active request after receiving its stop signal. Next, prove that the real routing path stops selecting it. Finally, prove that a caller can safely recover when neither guarantee is enough.

```mermaid
flowchart LR
    Direct["Direct Pod test"] --> Routed["Routed load test"]
    Routed --> Replay["Lost-response retry test"]
    Replay --> Release["Release with observed budgets"]
```

1. **Direct Pod test** shows that the container signal reaches Java, Spring drains HTTP, and the request finishes before the process exits.
2. **Routed load test** shows how long the gateway keeps sending work to a terminating Pod and whether the remaining replicas can handle the shift.
3. **Lost-response retry test** shows that retrying an operation after an uncertain result does not apply it twice.
4. **Release with observed budgets** means the hook, shutdown phases, and teardown fit the Pod deadline in the tested conditions, with room for variation.

For the routed test, repeat requests through a reachable gateway URL while you trigger a rollout restart in another terminal. `GATEWAY_URL` should point to the gateway route for this service. Each loop iteration below starts a fresh client request; that can still exercise backend connection reuse by the gateway. Use your normal load generator as well to check concurrent requests and client-side connection reuse.

```bash
while true; do
  curl --silent --show-error --output /dev/null \
    --write-out 'status=%{http_code} seconds=%{time_total}\n' \
    --max-time 20 "$GATEWAY_URL/healthz"
  sleep 1
done
```

```bash
kubectl rollout restart deployment/receipts
kubectl rollout status deployment/receipts
```

The health route is useful for spotting new requests that fail during routing changes. Concurrent slow requests are what test the drain. Run both. Also run one controlled negative test in a disposable environment: give the HTTP phase less time than an active demo request needs. Confirm that the caller sees a failure and that your logs distinguish a phase timeout from a forced process kill. A test that only succeeds when everything is fast does not verify the shutdown boundary.

For an order service, exercise replay separately. Send a request with a fixed idempotency key, intentionally discard a response after the order has committed, then send the same request with the same key. Check that both attempts map to one order. Do not infer this from a successful rollout or from an HTTP success rate.

Revisit the measurements when you change the gateway, add a long-lived endpoint, introduce a worker, or change the timeouts on a dependency. These changes alter who can still send work, what can remain active, or how long Java takes to exit. A grace period that fits a simple HTTP service is not automatically right for the next version of that service.

**Key points**
- Verify signal delivery, HTTP drain, and routing withdrawal separately.
- Test deadline expiry as well as the successful shutdown path.
- Make retries safe even when graceful shutdown cannot finish.
- Re-measure shutdown after changing routing, request behavior, or background work.
