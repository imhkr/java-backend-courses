# Liveness, Readiness and Startup Probes

At 09:00, you roll out a new version of `quote-api`, a Java service that calculates parcel prices. It takes 47 seconds to open its HTTP port while it loads a local rate sheet. The deployment tells Kubernetes to restart any container that fails three checks in a row. The first three checks fail before the port opens. Every new container dies before it can serve its first quote.

You increase the delay before checks begin. The rollout completes, but a database outage the next morning exposes a second mistake: the same health check tests the database and decides whether to restart Java. All six replicas restart against the same unavailable database. When it returns, all six rebuild their connection pools at once.

You change the checks to answer three different questions. The first gives a new container time to initialize. The second decides whether restarting this particular container could help. The third decides whether to send it new requests. A database outage no longer tells Kubernetes to kill Java.

A Kubernetes Pod is the unit that receives a network address and runs one or more containers. For `quote-api`, you run one application container per Pod. You want Kubernetes to keep that container running during a temporary loss of service capacity, but stop routing new quotes to the Pod until it can handle them again.

**A Kubernetes probe is a recurring check run by the node’s kubelet that reports whether a container has started, should keep running, or is ready to receive traffic.**

## Three Questions, Three Consequences

The kubelet is the Kubernetes agent on each node. It checks containers on that node and acts on the results. For an HTTP probe, the check is an HTTP request to the Pod. The difference between a startup, liveness, and readiness probe is not how the request is sent. It is what the kubelet does with the answer.

```mermaid
flowchart TD
    A["New container"] --> B["Startup check"]
    B -->|"Failure threshold reached"| C["Restart container"]
    B -->|"Success"| D["Liveness check"]
    B -->|"Success"| E["Readiness check"]
    D -->|"Failure threshold reached"| C
    E -->|"Success"| F["Pod eligible for Service traffic"]
    E -->|"Failure threshold reached"| G["Pod not ready for Service traffic"]
```
1. The kubelet starts the **New container** and runs the **Startup check**. While startup is pending, it does not execute the liveness or readiness checks.
2. If the **Startup check** reaches its failure threshold, the kubelet acts to **Restart container**. In a Deployment, the restart policy is `Always`; the replacement container starts with a fresh startup check.
3. A successful **Startup check** releases both the **Liveness check** and the **Readiness check**. These run independently; neither waits for a successful result from the other.
4. If the **Liveness check** reaches its failure threshold, the kubelet acts to **Restart container**. A passing result leaves the container running.
5. When the **Readiness check** succeeds, the **Pod eligible for Service traffic** outcome still depends on the Pod’s other readiness requirements. A Service is a stable network address for a set of Pods.
6. When the **Readiness check** reaches its failure threshold, the **Pod not ready for Service traffic** outcome removes it from ordinary Service traffic selection after the change propagates. The container keeps running and can become ready again.

A failure threshold is the number of consecutive failures required to act. A success threshold is the number of consecutive successes required after failure. Startup and liveness require `successThreshold: 1`. Readiness can require more than one successful check, which is useful when a recovering instance needs to show it can respond repeatedly before taking traffic again.

For `quote-api`, startup means “the application can answer on its HTTP port and reports that it is live.” Liveness means “the process can still serve the minimal local health request and has not declared itself broken.” Readiness means “the process is accepting requests and has a valid rate sheet.” If your startup check uses the liveness endpoint, it may pass before the application is ready for business traffic. That is intentional: readiness owns the remaining wait.

Choose an action before choosing a signal. An expired rate sheet can be repaired by publishing a valid replacement; restarting would throw away the in-memory state and force another load. Mark the Pod unready. A process that persistently cannot answer even a cheap local request may need a restart, but a brief pause under load does not justify one. That distinction is what the thresholds are for.

**Key points**
- Startup gates the other probes for each container instance.
- Liveness failure can restart a container; readiness failure does not.
- Choose checks according to what the resulting action can fix.

## Wire Spring Boot to Kubernetes

Spring Boot Actuator exposes operational endpoints, including health checks. A health indicator reports one condition; a health group combines selected conditions into an endpoint response. Put the checks on the same listener as the quote API so a healthy management listener cannot hide a broken application listener.

```mermaid
flowchart LR
    A["Kubelet"] -->|"Startup and liveness GET"| B["Liveness group on port 8080"]
    A -->|"Readiness GET"| C["Readiness group on port 8080"]
    B --> D["Liveness state"]
    C --> E["Readiness state"]
    C --> F["Rate sheet indicator"]
    F --> G["Published rate sheet"]
```
1. The **Kubelet** sends startup and liveness requests to the **Liveness group on port 8080**. The requests use the same listener as application requests.
2. The **Kubelet** sends readiness requests to the **Readiness group on port 8080**. A separate path lets the application return a different answer for traffic admission.
3. The **Liveness group on port 8080** reads the **Liveness state**. It does not look up a rate sheet or call a database.
4. The **Readiness group on port 8080** reads the **Readiness state**, which records whether Boot is accepting traffic.
5. The **Readiness group on port 8080** also calls the **Rate sheet indicator**. The group must not report a healthy result when that indicator reports `OUT_OF_SERVICE`.
6. The **Rate sheet indicator** reads the **Published rate sheet** from process memory. It checks whether the same data used by the quote handler is present and has not expired.

Use the `spring-boot-starter-webmvc` and `spring-boot-starter-actuator` dependencies in the Java application. In `src/main/resources/application.yml`, explicitly enable the probe groups so that local runs and cluster runs expose the same paths. Select the group members rather than pointing probes at the aggregate `/actuator/health` endpoint.

```yaml
server:
  port: 8080
management:
  endpoints:
    web:
      exposure:
        include: health
  endpoint:
    health:
      probes:
        enabled: true
      group:
        liveness:
          include: livenessState
        readiness:
          include: readinessState,rateSheet
```

Here is the application entry point and the state it uses. A rate sheet is an immutable snapshot: the cents-per-parcel rate and the instant at which that rate expires. The `AtomicReference` publishes the complete snapshot in one operation, so an HTTP request cannot read the rate from one update and the expiry from another.

```java
package com.example.quotes;

import java.time.Instant;
import java.util.Objects;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicReference;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.stereotype.Component;

@SpringBootApplication
public class QuoteApplication {
    public static void main(String[] args) {
        SpringApplication.run(QuoteApplication.class, args);
    }
}

record RateSheet(int centsPerParcel, Instant expiresAt) {
    RateSheet {
        if (centsPerParcel <= 0) {
            throw new IllegalArgumentException("Rate must be positive");
        }
        Objects.requireNonNull(expiresAt);
    }
}

@Component
final class RateSheetStore {
    private final AtomicReference<RateSheet> current = new AtomicReference<>();

    void publish(RateSheet sheet) {
        current.set(Objects.requireNonNull(sheet));
    }

    Optional<RateSheet> usableAt(Instant now) {
        RateSheet snapshot = current.get();
        return Optional.ofNullable(snapshot)
                .filter(sheet -> now.isBefore(sheet.expiresAt()));
    }
}
```

For a runnable exercise, seed a one-hour rate sheet with an `ApplicationRunner`, a callback Boot invokes during application startup. In production, replace the seed with your rate sheet loader. Validate each replacement before publishing it; if a refresh fails, leave the prior snapshot in place until it expires. The indicator does not perform that refresh.

```java
package com.example.quotes;

import java.time.Instant;
import java.time.temporal.ChronoUnit;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.health.contributor.Health;
import org.springframework.boot.health.contributor.HealthIndicator;
import org.springframework.stereotype.Component;

@Component
final class SeedRateSheet implements ApplicationRunner {
    private final RateSheetStore store;

    SeedRateSheet(RateSheetStore store) {
        this.store = store;
    }

    @Override
    public void run(ApplicationArguments args) {
        store.publish(new RateSheet(275, Instant.now().plus(1, ChronoUnit.HOURS)));
    }
}

@Component("rateSheet")
final class RateSheetHealthIndicator implements HealthIndicator {
    private final RateSheetStore store;

    RateSheetHealthIndicator(RateSheetStore store) {
        this.store = store;
    }

    @Override
    public Health health() {
        // Read local state; never fetch a rate sheet from a probe.
        return store.usableAt(Instant.now()).isPresent()
                ? Health.up().build()
                : Health.outOfService().build();
    }
}
```

Readiness does not enforce a rule inside the quote handler. A request might already be in flight, arrive on an existing connection, or reach the Pod before a routing update takes effect. The handler uses the same freshness rule and returns HTTP `503 Service Unavailable` when it cannot quote safely.

```java
package com.example.quotes;

import java.time.Instant;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
final class QuoteController {
    private final RateSheetStore store;

    QuoteController(RateSheetStore store) {
        this.store = store;
    }

    @GetMapping("/quotes/one-parcel")
    ResponseEntity<Integer> quoteOneParcel() {
        return store.usableAt(Instant.now())
                .map(sheet -> ResponseEntity.ok(sheet.centsPerParcel()))
                .orElseGet(() -> ResponseEntity.status(503).build());
    }
}
```

Save the following as `quote-api.yaml` and set `image` to the image you built and published. A Deployment maintains the desired replicas; the Service selects the Pods that carry the `app: quote-api` label. The kubelet targets the named container port directly, not the Service’s port mapping.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: quote-api
spec:
  replicas: 3
  selector:
    matchLabels:
      app: quote-api
  template:
    metadata:
      labels:
        app: quote-api
    spec:
      containers:
        - name: quote-api
          image: registry.example.com/quote-api:1.0.0
          ports:
            - name: http
              containerPort: 8080
          startupProbe:
            # Give slow initialization its own window.
            httpGet:
              path: /actuator/health/liveness
              port: http
            periodSeconds: 5
            timeoutSeconds: 2
            failureThreshold: 36
          livenessProbe:
            httpGet:
              path: /actuator/health/liveness
              port: http
            periodSeconds: 10
            timeoutSeconds: 2
            failureThreshold: 3
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: http
            periodSeconds: 5
            timeoutSeconds: 2
            failureThreshold: 2
            successThreshold: 2
---
apiVersion: v1
kind: Service
metadata:
  name: quote-api
spec:
  selector:
    app: quote-api
  ports:
    - port: 80
      targetPort: http
```

The startup setting gives you roughly three minutes of tolerance, not a precise three-minute deadline. Check timing depends on when probing starts, when attempts finish, and how the node schedules work. Set the window from measured cold starts with production-sized data and realistic CPU constraints. Do not set it to the time you saw on a warm laptop.

**Key points**
- Target named Actuator health groups on the application listener.
- Readiness checks the same local state that the request handler uses.
- Startup tolerance and post-start failure detection are separate settings.

## Under the Hood

When you write `readinessProbe.httpGet`, you configure the kubelet, not a Spring scheduler. The Kubernetes API server stores the Pod specification. Once the Pod is assigned to a node, the kubelet uses that specification to arrange container execution and register probe workers. The Java process neither creates these workers nor decides how many consecutive failures count.

```mermaid
sequenceDiagram
    participant K as Kubelet
    participant T as Tomcat
    participant H as Actuator health web extension
    participant P as Kubernetes API
    participant E as EndpointSlice controller
    participant R as Traffic routing
    K->>T: GET readiness path
    T->>H: Dispatch through Spring MVC
    H->>H: Evaluate group members, aggregate statuses, and map to HTTP
    H-->>T: HTTP response with status 503
    T-->>K: Send HTTP 503
    K->>K: Readiness failure threshold reached
    K->>P: Publish Pod status with Ready=False
    P-->>E: Pod status watch update
    E->>P: Update EndpointSlice endpoint to ready=false
    P-->>R: EndpointSlice watch update
    R->>R: Apply update and exclude the unready endpoint
```
1. The **Kubelet** sends `GET` for the readiness path to **Tomcat** at the Pod IP and resolved container port. It does not send the check through the Service.
2. **Tomcat** dispatches the request on a server thread. Spring MVC routes it to the **Actuator health web extension**.
3. The **Actuator health web extension** evaluates the contributors selected by the readiness group and aggregates their statuses. An expired rate sheet produces `OUT_OF_SERVICE` in this example, even if Boot’s own readiness state still says it accepts traffic.
4. The **Actuator health web extension** maps `OUT_OF_SERVICE` to HTTP `503` by default. **Tomcat** sends that response to the **Kubelet**, which judges the check by the HTTP result, not the JSON body.
5. The **Kubelet** counts consecutive failed results in the readiness probe worker. A failure below the threshold does not change an already-ready result; this diagram follows the failure that reaches the threshold.
6. The **Kubelet** publishes the resulting Pod status to the **Kubernetes API**. The Pod’s `Ready` condition becomes `False` even though the Java process is still running.
7. The **EndpointSlice controller** observes the Pod status change and updates the endpoint’s `conditions.ready` to `false` for this Service. **Traffic routing** observes the resulting EndpointSlice update separately.
8. **Traffic routing** stops choosing the unready Pod for ordinary new Service traffic once its implementation has applied the update. Existing connections are not closed by the readiness result.

**Before the first request.** In Boot’s servlet application context, `onRefresh()` creates the embedded Tomcat server, but its connectors are removed during that phase. `WebServerStartStopLifecycle` starts the web server during `finishRefresh()`, after singleton initialization; only then does the application port open. A probe sent earlier cannot reach Actuator. Increasing a health method’s timeout cannot help when no application socket is listening.

Boot’s `ApplicationAvailability` interface exposes the application’s liveness and readiness states. Boot publishes `LivenessState.CORRECT` after the context has refreshed, before calling application runners. It publishes `ReadinessState.ACCEPTING_TRAFFIC` after runners finish and the application reaches its ready phase. Therefore startup can succeed while `SeedRateSheet` is still running, but the readiness group cannot succeed until Boot accepts traffic and the store contains a usable rate sheet. If the runner takes an unbounded time after liveness becomes correct, the Pod can remain unready without a startup restart. Give startup work its own bounded failure handling rather than assuming this startup probe bounds all initialization.

**On the application side.** `HealthEndpointWebExtension` handles web access to the health endpoint. The named group selects which contributors to evaluate. For the group in the sequence, the readiness state indicator reads `ApplicationAvailability`, and `RateSheetHealthIndicator` reads the snapshot reference. Actuator aggregates the returned statuses and maps the result to HTTP. With the defaults, `DOWN` and `OUT_OF_SERVICE` map to `503`; an `UP` result maps to `200`. No background thread periodically calls your custom indicator in this design: the HTTP request triggers it, and its work uses the application’s request-handling capacity.

**On the node side.** The kubelet’s probe manager runs workers for the configured probes. A worker keeps track of the current container ID, its last result, and the run length of consecutive matching results. Results are tracked separately for startup, liveness, and readiness. That separation lets a successful liveness check coexist with failed readiness. HTTP results from `200` through `399` count as success for the HTTP status check; a refused connection or a request that exceeds the timeout can fail without an HTTP status at all. Make your health endpoints return `200` or `503` directly rather than relying on redirects.

**After the result.** A startup success sets the started state for that container instance and allows liveness and readiness execution. A readiness failure feeds status reporting; the kubelet does not signal the Java process. A startup or liveness failure at its threshold feeds the kubelet’s reconciliation of the running Pod with its specification. The kubelet asks the container runtime to stop the failing container and restarts it according to policy. This is a container restart inside the same Pod, not a Deployment rollout; a repeatedly failing container can enter restart backoff, where each new attempt may be delayed.

### See It Yourself

Apply the manifest after setting the image. Watch the Pods and EndpointSlices in separate terminals; the Pod’s change and the endpoint update are two observations, not one atomic operation.

```bash
kubectl apply -f quote-api.yaml
kubectl get pods -l app=quote-api -w
```

```bash
kubectl get endpointslices \
  -l kubernetes.io/service-name=quote-api -o yaml --watch
```

To trigger a readiness-only failure in a disposable deployment, shorten the seed’s expiry to 90 seconds before building the exercise image. Select one of the resulting Pods and forward its port directly. Run `curl` before and after expiry. A timed-out or failed probe is also diagnosable with `kubectl describe pod`; it reports probe-related events when available. Port forwarding observes the application’s HTTP response, not the kubelet’s network path.

```bash
pod=$(kubectl get pods -l app=quote-api \
  -o jsonpath='{.items[0].metadata.name}')
kubectl describe pod "$pod"
kubectl port-forward "pod/$pod" 18080:8080
```

```bash
curl -i http://localhost:18080/actuator/health/liveness
curl -i http://localhost:18080/actuator/health/readiness
curl -i http://localhost:18080/quotes/one-parcel
```

After expiry, expect liveness to stay at `200`, while readiness and quotes return `503`. After the failure threshold and routing propagation, the Pod should stop being selected for new Service traffic without an expiry-driven increase in its restart count. Watch Pod readiness and the endpoint’s `conditions.ready` rather than assuming that an unready Pod’s address disappears from the EndpointSlice object.

**Key points**
- The HTTP listener can open before Boot is ready for business traffic.
- The kubelet caches results separately by probe type and container ID; the consecutive-result counter belongs to the probe worker and can carry over when the container ID changes.
- Readiness reaches routing through Pod status and EndpointSlice updates.
- HTTP status and restart count distinguish an application refusal from a container restart.

## Design for Load and Failure

A health check shares some of the resources it measures. On the application port, it needs a socket and a chance to run on a request thread. A long JVM pause, CPU throttling, or stalled request handlers can make a good application miss a two-second timeout. If all replicas share the same bottleneck, they may all miss it together.

```mermaid
flowchart TD
    A["Requests slow down"] --> B{"What failed?"}
    B -->|"Shared database"| C["Keep liveness independent"]
    B -->|"Instance loses valid rate sheet"| D["Fail readiness and keep running"]
    B -->|"Instance stops answering HTTP"| E["Allow transient failures"]
    E -->|"Failure threshold reached"| F["Restart the container"]
```
1. **Requests slow down** is the symptom. **What failed?** asks whether the cause is shared, local and repairable without a restart, or local and persistent enough to justify one.
2. For a **Shared database** failure, **Keep liveness independent**. Restarting does not repair the database, and reconnecting replicas can make recovery harder.
3. When an **Instance loses valid rate sheet**, **Fail readiness and keep running**. The instance cannot quote, but a replacement rate sheet can still make it useful again.
4. If an **Instance stops answering HTTP**, **Allow transient failures**. One timeout could come from a short pause or a temporarily full request queue.
5. When **Failure threshold reached** indicates repeated misses of the liveness probe, **Restart the container**. Treat repeated restarts across replicas as evidence to investigate shared load or resource constraints, not as proof that every JVM independently broke.

The following is the wrong liveness configuration for an application that has a database health contributor named `db`. It ties the fate of each Java process to a shared service. It can also put connection acquisition on the probe’s critical path, so pool exhaustion becomes a reason to restart the very replicas that need to recover.

```yaml
management:
  endpoint:
    health:
      group:
        liveness:
          # Wrong: a shared database outage can restart every replica.
          include: livenessState,db
```

```yaml
management:
  endpoint:
    health:
      group:
        liveness:
          include: livenessState
        readiness:
          # Right: check the instance's ability to serve safe quotes.
          include: readinessState,rateSheet
```

Do not move every dependency from liveness into readiness by default. If all replicas depend on one database and have no fallback, removing every replica may be the correct way to stop routing requests that cannot work. It also means clients lose the application’s controlled error response through that Service. If the application can serve cached quotes or other useful requests without the database, make readiness reflect that capability and handle the unavailable operation at the request boundary. Kubernetes readiness applies to the Pod, not to individual routes.

Tune liveness and readiness against different costs. An unready replica takes capacity out of the pool; if the remaining replicas are already near saturation, they may then fail their own checks. A liveness restart destroys local state and adds cold-start work. Prefer fast, local checks, then choose `timeoutSeconds`, `periodSeconds`, and thresholds from observations under representative load. Two readiness successes can reduce rapid removal and reentry, but also delay recovery. Neither probe setting fixes an undersized request pool.

A separate management port can keep operations endpoints responsive when the application listener is wedged. That is useful for diagnostics and misleading if it is your only test of whether the application can take traffic. If you operate a separate management listener, Boot’s `management.endpoint.health.probes.add-additional-paths: true` exposes `/livez` and `/readyz` on the main server port. Also verify the probe URLs under the actual security configuration. A check that gets `401` or `403` fails; an authentication redirect is not a sound health signal. Allow the exact probe paths to return their health status without credentials, and avoid exposing health details or other Actuator endpoints unnecessarily.

**Key points**
- Never tie liveness to the availability of a shared dependency.
- Probe timeouts can reflect saturation, not a process that needs restarting.
- Put traffic-admission checks on the application listener.
- Readiness is a whole-Pod decision; application code still owns per-request behavior.

## What Probes Are NOT

```mermaid
flowchart LR
    A["Probe result"] --> B["Container and Pod decisions"]
    C["Client journey check"] --> D["Customer-path evidence"]
    E["Shutdown coordination"] --> F["In-flight work handling"]
    G["Startup deadline in code"] --> H["Bounded initialization work"]
```
1. A **Probe result** drives **Container and Pod decisions**: whether the kubelet should restart a container or a Pod should be eligible for normal traffic.
2. A **Client journey check** provides **Customer-path evidence** by exercising an externally visible operation, such as requesting a quote through the public entry point.
3. **Shutdown coordination** handles **In-flight work handling** by controlling how the application stops accepting work and finishes requests it already accepted.
4. A **Startup deadline in code** gives you **Bounded initialization work**. It limits the actual wait for rate-sheet data; a startup probe can only observe its configured HTTP signal.

### Not an End-to-End Monitor

The kubelet reaches a Pod directly. A passing probe says nothing about client DNS, the public TLS certificate, or whether a real quote request gets the expected price. Use a separate check through the public route for that evidence. Do not turn the liveness endpoint into a synthetic quote transaction: a customer-path failure is not necessarily a reason to restart a container.

### Not a Graceful Shutdown Procedure

Marking a Pod unready does not finish existing requests or close established connections. Routing changes take time to reach all traffic-handling components. The application still needs shutdown behavior that stops admitting work and gives accepted work a bounded time to finish. Even outside shutdown, the quote handler’s `503` is the last line of defense when a request arrives after the rate sheet expires.

### Not a Deadline for Every Startup Task

The startup probe stops running once it succeeds for a container instance. If the liveness URL succeeds while an application runner is waiting on a source of rate data, Kubernetes will not restart the container just because that runner is still waiting. Set deadlines on initialization calls. For work that cannot be completed, either leave readiness false and retry through a deliberate recovery path or fail startup explicitly when the process cannot make progress on its own.

**Key points**
- A Pod-local HTTP success does not prove the customer path works.
- Removing a Pod from normal routing does not drain its connections.
- The startup probe bounds failure to reach its signal, not every startup operation.

## Putting It All Together

Use the rollout to check the policy, not just whether the manifest is accepted. Test three cases: a slow process that eventually opens its port, a live process with an expired rate sheet, and a process that persistently cannot answer its local liveness request. These cases should produce three different outcomes: wait, withdraw traffic, and restart.

```mermaid
stateDiagram-v2
    [*] --> Starting
    Starting --> LiveNotReady: Startup check passes
    Starting --> Restarting: Startup failures reach threshold
    LiveNotReady --> Serving: Readiness successes reach threshold
    Serving --> LiveNotReady: Readiness failures reach threshold
    Serving --> Restarting: Liveness failures reach threshold
    LiveNotReady --> Restarting: Liveness failures reach threshold
    Restarting --> Starting: New container instance
```
1. The initial state enters **Starting** when a new container instance begins its startup checks. This diagram models probe outcomes, not the full Pod lifecycle.
2. **Starting** moves to **LiveNotReady** once the startup check passes. Liveness and readiness can now run, but readiness has not yet admitted the Pod to traffic.
3. **Starting** moves to **Restarting** if consecutive startup failures reach the threshold.
4. **LiveNotReady** moves to **Serving** when consecutive readiness successes reach the configured threshold and the Pod is otherwise ready. Routing can begin selecting it once the update propagates.
5. **Serving** returns to **LiveNotReady** when consecutive readiness failures reach the threshold. The same Java process can recover and enter **Serving** again.
6. **Serving** moves to **Restarting** when consecutive liveness failures reach the threshold, even if the last recorded readiness result was good.
7. **LiveNotReady** also moves to **Restarting** on repeated liveness failure. Being out of the traffic pool does not turn liveness off.
8. **Restarting** returns to **Starting** with a new container instance. The kubelet may wait before this attempt if restart backoff applies.

During the rollout, check that the Deployment becomes available on schedule and inspect which Pods are ready and which have restarted. A successful rollout is only the first test: you still want evidence that the live-but-unready case does not create a restart loop.

```bash
kubectl rollout status deployment/quote-api --timeout=5m
kubectl get pods -l app=quote-api \
  -o custom-columns='POD:.metadata.name,READY:.status.containerStatuses[0].ready,RESTARTS:.status.containerStatuses[0].restartCount'
kubectl get endpointslices \
  -l kubernetes.io/service-name=quote-api -o yaml
```

For the slow-start case, compare healthy cold starts under realistic resource constraints with the startup window. For the readiness case, use the expiry exercise and check that direct liveness still passes while Service traffic selection changes. For the liveness case, in a disposable environment, point the liveness probe at a path you have first verified returns `404`, leaving the startup path unchanged. Confirm that the kubelet reports liveness failures and restarts the container, then restore the manifest. That test exercises the restart policy, not a JVM hang; test actual pause and overload behavior separately.

The rule to keep is simple: give startup enough time to succeed, make readiness say whether new work is welcome, and let liveness demand a restart only when replacing this process is a reasonable recovery action.

**Key points**
- Verify waiting, traffic withdrawal, and restart as separate outcomes.
- Inspect HTTP responses, Pod readiness, endpoint readiness, and restart counts together.
- Tune against cold starts and production load, not just local runs.
