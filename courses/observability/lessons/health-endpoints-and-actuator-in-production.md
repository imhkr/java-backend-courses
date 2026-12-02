# Health Endpoints and Actuator in Production

At 09:10, the checkout service could still serve carts, but its PostgreSQL database stopped accepting new connections. The team had wired Kubernetes to call `/actuator/health` for every check. The database failure made that endpoint return `503`, and Kubernetes began restarting checkout containers. The restarts did not repair PostgreSQL. They did close working connections and force each replacement process to reconnect.

The endpoint had answered a useful question: “Is everything we check working?” Kubernetes was asking two narrower questions. A *liveness probe* asks whether restarting the container could help. A *readiness probe* asks whether this instance should receive traffic now. Those questions can have different answers during the same incident.

The team moved the probes onto the same HTTP port that served checkout requests. Liveness reported the application's own state, without contacting PostgreSQL. Readiness reported whether the instance was accepting traffic, with a separate policy decision about whether losing PostgreSQL should remove the instance from service.

On the next database incident, checkout stayed running. On-call engineers could still query the overall health endpoint, while Kubernetes acted only on the signals intended for it. The service did not become immune to database failure; it stopped turning that failure into a restart loop.

**Spring Boot Actuator exposes operational endpoints, and a health group selects which health checks answer a particular operational question.**

## Ask Three Different Questions

A *health contributor* supplies one or more checks. An individual check is a *health indicator*: it returns a status such as `UP` or `DOWN`, optionally with details. A health group selects contributors and combines their statuses into one result. The overall health endpoint also combines statuses, but it is not a substitute for deciding which checks belong to each audience.

Start with three decisions for checkout. The *kubelet*, the Kubernetes agent running on each node, owns the probe decisions. Operators own the broader diagnosis. Write down what each caller will do with a failure before choosing the checks.

```mermaid
flowchart TD
    K["Kubelet"] --> L["Liveness: GET /livez"]
    K --> R["Readiness: GET /readyz"]
    L --> LS["Repeated failure: restart container"]
    R --> RS["Failure threshold reached: mark unready"]
    O["Operator"] --> H["Diagnostics: GET /actuator/health"]
    H --> D["Investigate reported component status"]
```

1. The **Kubelet** calls **Liveness: GET /livez**. If failures reach the configured threshold, **Repeated failure: restart container** is the action. Use this check for failures where a fresh process can plausibly help.
2. The **Kubelet** also calls **Readiness: GET /readyz**. At the failure threshold, **Failure threshold reached: mark unready** tells Kubernetes that the instance should not receive normal Service traffic. The container is not restarted for this reason.
3. The **Operator** calls **Diagnostics: GET /actuator/health** and uses **Investigate reported component status** to choose what to inspect next. The diagnostic result itself issues no Kubernetes command.

Decide readiness from the perspective of the caller sending a request. If one checkout instance has lost a local resource and its peers can still serve, removing that instance can help. If every replica uses the same PostgreSQL cluster, including PostgreSQL in every readiness check can remove every replica at once. Clients then lose any useful behavior the service could still offer, such as displaying an existing cart or returning a deliberate error for writes.

The reverse decision also has a cost. If you keep readiness independent of PostgreSQL, Kubernetes can route traffic to an instance that cannot place an order. That is a legitimate design only if the request path handles the outage: bound the wait, preserve any behavior that still works, and return a controlled failure for operations that cannot proceed. The health endpoint does not implement those choices for you.

A *startup probe* asks whether the process has finished starting far enough for the other probes to take over. Until it succeeds, Kubernetes holds back liveness and readiness probing. Use it to give slow initialization its own budget rather than making steady-state liveness tolerate a long outage. A startup probe can also cause a restart when its failures reach the threshold, so its target must not make a shared database outage look like a failed process boot.

**Key points**
- Liveness means “restart may help”; readiness means “do not route here now.”
- A shared dependency in readiness can remove all replicas together.
- Startup gets its own failure budget; diagnostics get their own audience.

## Build the Endpoint Contract

Use the Actuator starter alongside the servlet web starter. The *management port* is a separate HTTP listener for operational traffic. In this example, checkout serves application traffic on `8080`, while Actuator's management listener binds to loopback on `8081`. That keeps the diagnostic endpoint off the Pod's network-facing listener. The two probe paths are also made available on the main server so a successful check has to reach the server that actually handles checkout requests.

In a Maven project managed by the Spring Boot `4.2.0` parent or BOM, add these dependencies. The starter brings in Actuator's endpoint infrastructure; the web starter gives the application its servlet server and Spring MVC request handling.

```xml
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
```

The application class gives you a runnable starting point. In an existing checkout service, keep its existing application class.

```java
package com.example.checkout;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CheckoutApplication {

    public static void main(String[] args) {
        SpringApplication.run(CheckoutApplication.class, args);
    }
}
```

Configure `application.yml` explicitly. *Exposure* determines which Actuator endpoints are made available over a transport such as HTTP. It is not an authorization rule. Binding the management listener to `127.0.0.1` restricts who can connect to that port over the network; it does not authenticate processes that can already reach the listener.

```yaml
server:
  port: 8080

management:
  server:
    port: 8081
    address: "127.0.0.1"
  endpoints:
    web:
      exposure:
        include: "health"
  endpoint:
    health:
      show-components: "always"
      show-details: "never"
      probes:
        enabled: true
        add-additional-paths: true
      group:
        liveness:
          include: "livenessState"
          show-components: "never"
          show-details: "never"
        readiness:
          include: "readinessState"
          show-components: "never"
          show-details: "never"
```

`add-additional-paths` publishes `/livez` and `/readyz` on the main server. The management listener still serves `/actuator/health`, `/actuator/health/liveness`, and `/actuator/health/readiness`. Setting `show-components` to `always` lets operators see component names and statuses in the overall health response; `show-details: never` suppresses the additional fields returned by indicators. The two probe groups explicitly suppress both.

```mermaid
flowchart LR
    K["Kubelet"] --> M["Main server: 8080"]
    M --> L["/livez: livenessState"]
    M --> R["/readyz: readinessState"]
    O["Local operator access"] --> P["Management server: 8081"]
    P --> H["/actuator/health: overall status"]
```

1. The **Kubelet** connects to **Main server: 8080**. The probe travels through the listener that checkout clients use instead of proving only that the management listener is reachable.
2. The **Main server: 8080** routes **/livez: livenessState** to the liveness group. That group checks only the application's liveness state.
3. The **Main server: 8080** routes **/readyz: readinessState** to the readiness group. That group checks only the application's readiness state.
4. **Local operator access** reaches **Management server: 8081** from the same network namespace, such as a shell inside the application container with `curl` available. A request to the Pod IP on `8081` does not reach a loopback-only listener.
5. The **Management server: 8081** serves **/actuator/health: overall status**, which can report a wider set of contributors than either probe group.

Here is the relevant `application.yml` setting to avoid. It exposes every available web endpoint, not just the one this design needs. Other settings may still restrict particular endpoints, but this wildcard is not the restriction.

```yaml
management:
  endpoints:
    web:
      exposure:
        include: "*" # Wrong: exposes every available web endpoint.
```

If Spring Security protects the main listener, allow unauthenticated `GET` requests to the exact `/livez` and `/readyz` paths in the application's `SecurityFilterChain`. Keep the rest of its authorization rules intact. A kubelet should not need an application login, and a broad exception for `/actuator/**` on an externally reachable listener is not a fix for a `401` on `/readyz`. Check both paths through the real deployment configuration, including any port or path rewrites.

**Key points**
- Put probes on the listener whose ability to serve traffic matters.
- Web exposure, network reachability, authorization, and response detail are separate controls.
- Keep probe responses minimal; give operators a separate diagnostic path.

## Under the Hood

The important distinction is between *wiring* and *evaluation*. At startup, Boot builds the contributors, groups, and HTTP mappings. It does not turn the health endpoint into a background worker that polls each contributor on a schedule. A health request selects a group and evaluates its contributors on the request path.

First, Boot's auto-configuration contributes `ApplicationAvailabilityBean`, which implements `ApplicationAvailability`. It records application availability events, including changes to `LivenessState` and `ReadinessState`. Boot publishes `LivenessState.CORRECT` after the application context has refreshed, and `ReadinessState.ACCEPTING_TRAFFIC` after application and command-line runners finish and the application reaches its ready phase. The states are separate so a functioning process can explicitly refuse traffic without declaring itself broken.

The order matters for a servlet application. Boot creates embedded Tomcat during context refresh, but it starts the server's connectors through `WebServerStartStopLifecycle` during `finishRefresh()`, after non-lazy singletons have been initialized. A socket can therefore be reachable while startup work in a runner is still in progress. The readiness check answers a stronger question than “did a TCP connection succeed?” The startup probe below uses `/livez`, so finishing slower runner work does not have to make the liveness signal fail.

At the same time, Actuator makes the availability indicators available as health contributors. `LivenessStateHealthIndicator` and `ReadinessStateHealthIndicator` read `ApplicationAvailability`. Actuator uses a `HealthContributorRegistry` to find contributors by name and health endpoint groups to select the names to evaluate. The group definition is not a copy of the indicators' last results. It is a rule for selecting contributors when a group is requested.

Spring MVC registers the HTTP mappings for the endpoint operations, including the additional probe paths. Follow a single `GET /readyz` after startup:

```mermaid
sequenceDiagram
    participant K as Kubelet
    participant M as Spring MVC
    participant W as Health web extension
    participant I as Readiness indicator
    participant A as Availability bean
    K->>M: GET /readyz
    M->>W: Invoke health read operation
    W->>I: Evaluate readinessState
    I->>A: Read readiness state
    A-->>I: ACCEPTING_TRAFFIC
    I-->>W: Health UP
    W-->>M: Health response with HTTP 200
    M-->>K: 200 with status UP
```

1. The **Kubelet** sends `GET /readyz` to **Spring MVC** through Tomcat on the main port. In the normal servlet path, a server request thread handles the call.
2. **Spring MVC** invokes the health read operation on the **Health web extension**, `HealthEndpointWebExtension`. The additional path selects the `readiness` group rather than the overall health result.
3. The **Health web extension** evaluates the group's selected contributor, `readinessState`, by invoking the **Readiness indicator**, `ReadinessStateHealthIndicator`. It does not invoke unrelated contributors from the registry.
4. The **Readiness indicator** reads the current readiness state from the **Availability bean**, `ApplicationAvailabilityBean`. This is an in-process read, not a network call or a scan of request threads.
5. The **Availability bean** returns `ACCEPTING_TRAFFIC`, and the **Readiness indicator** turns it into a `Health` result with status `UP` for the **Health web extension**.
6. The **Health web extension** combines the selected result and maps `UP` to HTTP `200`. **Spring MVC** writes that status and the minimal body back to the **Kubelet**. The kubelet uses the HTTP status, not the JSON body, for its decision.

Two distinct pieces of policy run in step 6. A `StatusAggregator` chooses the overall health status from the selected contributor statuses; it does not count votes. A group with one `DOWN` contributor and several `UP` contributors is `DOWN` under the default ordering. An `HttpCodeStatusMapper` then maps the aggregate to an HTTP status. By default, `DOWN` and `OUT_OF_SERVICE` produce `503`; `UP` and `UNKNOWN` produce `200`. Readiness maps `REFUSING_TRAFFIC` to `OUT_OF_SERVICE`, so it naturally produces a failing probe response. If you add custom health statuses or mappings, test the actual HTTP result, not just the value under `status`.

The synchronous request path also explains the effect of expensive health checks. If an indicator opens a JDBC connection, the HTTP request cannot finish until that check finishes. Waiting for a pooled connection and waiting for the database to answer are separate delays. A kubelet probe timeout limits how long the kubelet waits; it does not by itself terminate a blocked JDBC call on the server. Under load, probes can therefore consume request threads even after their callers have given up. Separate groups prevent a diagnostic dependency check from taking that path on every probe.

### See It Yourself

Run checkout locally. Use `--noproxy '*'` so a proxy configured in your shell cannot affect the result. The first two commands show the response status and body. The third shows the component list on the management listener; which components appear depends on the dependencies you install.

```bash
curl --noproxy '*' -i http://127.0.0.1:8080/livez
curl --noproxy '*' -i http://127.0.0.1:8080/readyz
curl --noproxy '*' -i http://127.0.0.1:8081/actuator/health
```

Set breakpoints in `HealthEndpointWebExtension` and `ReadinessStateHealthIndicator`. Send only the `/readyz` request and follow the call from the named group to its indicator. Then query the overall endpoint and compare which contributors run. Do this locally: pausing a server thread in a live container can turn the debugging session into a probe failure.

**Key points**
- Startup builds the mappings, contributors, and selection rules; HTTP requests evaluate the selected checks.
- Availability indicators read application state; they do not test PostgreSQL.
- Status aggregation and HTTP status mapping are separate decisions.
- A caller's probe timeout is not a server-side operation deadline.

## Choose Failure Behavior Before Deploying

The wrong Kubernetes configuration below makes the overall diagnostic result control restarts. It also assumes that Actuator is served on the main port. With the separate listener from this lesson, the path on `8080` does not serve the intended endpoint; on a deployment where that path does exist, a database `DOWN` can still make the probe fail.

```yaml
livenessProbe:
  httpGet:
    path: /actuator/health # Wrong: a diagnostic result controls restarts.
    port: 8080
  periodSeconds: 10
  timeoutSeconds: 2
  failureThreshold: 3
```

Use independent paths in the checkout container specification. A *failure threshold* counts consecutive failures before a probe is considered failed. The values here are examples, not timing guarantees: choose them from the startup times and request delays you observe under deployment and load.

```yaml
startupProbe:
  httpGet:
    path: /livez
    port: 8080
  periodSeconds: 5
  timeoutSeconds: 2
  failureThreshold: 24

livenessProbe:
  httpGet:
    path: /livez # Right: shared dependency failures do not drive restarts.
    port: 8080
  periodSeconds: 10
  timeoutSeconds: 2
  failureThreshold: 3

readinessProbe:
  httpGet:
    path: /readyz # Right: traffic eligibility has its own signal.
    port: 8080
  periodSeconds: 5
  timeoutSeconds: 2
  failureThreshold: 2
```

The startup configuration allows roughly two minutes of failed attempts at its configured cadence before a restart. It does not mean all application initialization is finished once `/livez` succeeds. Readiness may still fail while runners complete. Steady-state liveness tolerates isolated failures, while readiness can respond sooner to an instance that is no longer serving.

```mermaid
flowchart TD
    S["Startup probe"] -->|succeeds| P["Enable steady-state probes"]
    S -->|failure threshold reached| X["Restart container"]
    P --> L["Liveness probe"]
    P --> R["Readiness probe"]
    L -->|failure threshold reached| X
    R -->|failure threshold reached| U["Mark instance unready"]
    U -->|readiness succeeds again| T["Mark instance ready"]
```

1. The **Startup probe** checks whether checkout reaches its liveness endpoint. If it succeeds, **Enable steady-state probes** allows the normal liveness and readiness checks to run. If its failure threshold is reached first, **Restart container** gives the process another start attempt.
2. **Enable steady-state probes** activates the **Liveness probe** and the **Readiness probe** independently. A successful liveness check does not mark the instance ready.
3. If the **Liveness probe** reaches its failure threshold, **Restart container** is the action. Keep shared dependencies out of that decision.
4. If the **Readiness probe** reaches its failure threshold, **Mark instance unready** removes the instance from normal Service routing as the change propagates. It does not cancel in-flight requests or close existing connections on its own.
5. After **Mark instance unready**, a successful readiness check satisfies this example's default single-success recovery requirement. **Mark instance ready** makes the instance eligible for traffic again.

There is still a load-related failure to plan for: a cheap endpoint can time out if all request threads are busy. A main-port probe is useful precisely because it can observe that the serving path is stuck. But a burst that fills request threads for a few seconds is not necessarily a reason to restart. If several replicas fail liveness together, the remaining replicas take more traffic and can fail in turn. Tune liveness against periods of real contention, and bound request concurrency and dependency waits rather than treating the restart threshold as a capacity control.

When you need a custom check, prefer reading a local fact that the service already owns. Suppose checkout has an in-memory routing snapshot with the countries in which it can accept orders. It is local to each replica, and running without any installed snapshot would reject every order. Model the snapshot as an immutable set published through an atomic reference. The same snapshot is available to the request path; the health check does not fetch a new copy.

```java
package com.example.checkout;

import java.util.Objects;
import java.util.Set;
import java.util.concurrent.atomic.AtomicReference;

import org.springframework.stereotype.Component;

@Component
public class CheckoutRoutingSnapshot {

    private final AtomicReference<Set<String>> activeCountries =
            new AtomicReference<>();

    public void install(Set<String> countries) {
        Set<String> validated = Set.copyOf(
                Objects.requireNonNull(countries, "countries"));
        if (validated.isEmpty()) {
            throw new IllegalArgumentException("Routing snapshot is empty");
        }
        activeCountries.set(validated);
    }

    public boolean isInstalled() {
        return activeCountries.get() != null;
    }

    public boolean serves(String country) {
        Set<String> snapshot = activeCountries.get();
        return snapshot != null && snapshot.contains(country);
    }
}
```

```java
package com.example.checkout;

import org.springframework.boot.health.contributor.Health;
import org.springframework.boot.health.contributor.HealthIndicator;
import org.springframework.stereotype.Component;

@Component("checkoutRouting")
public class CheckoutRoutingHealthIndicator implements HealthIndicator {

    private final CheckoutRoutingSnapshot routingSnapshot;

    public CheckoutRoutingHealthIndicator(CheckoutRoutingSnapshot routingSnapshot) {
        this.routingSnapshot = routingSnapshot;
    }

    @Override
    public Health health() {
        return routingSnapshot.isInstalled() // Read local state without waiting.
                ? Health.up().build()
                : Health.outOfService().build();
    }
}
```

If this snapshot is required to serve every request, change the readiness group's `include` value as shown here. Do not apply this change until the checkout loader calls `install` with successfully validated data. Without that wiring, the example intentionally stays unready. If the snapshot gates only order placement and the service still performs useful work without it, keep the check diagnostic instead.

```yaml
management:
  endpoint:
    health:
      group:
        readiness:
          include: "readinessState,checkoutRouting" # Add only if all traffic needs it.
```

This indicator answers “has this replica installed a snapshot?” It does not answer “can the configuration server be reached?” A failed refresh does not erase the last installed snapshot. That behavior is right only as long as using the last copy is acceptable. If the data has a freshness limit, make the request path and the check agree on what happens when the copy expires. Otherwise the probe can report `UP` while requests reject the same snapshot as too old.

**Key points**
- Give startup, liveness, and readiness independent thresholds and meanings.
- Keep live calls to shared dependencies off the liveness path.
- Prefer a bounded local check that reads the same state as the request path.
- Check probe behavior under connection-pool and request-thread contention.

## What Actuator Health Is NOT

```mermaid
flowchart LR
    H["One health response"] --> A["Not a business transaction"]
    H --> B["Not an access-control rule"]
    H --> C["Not a historical record"]
```

1. **One health response** is **Not a business transaction**. It evaluates selected checks without establishing that a real customer operation can complete.
2. **One health response** is **Not an access-control rule**. Revealing only `UP` or `DOWN` limits the response body, not who can reach the URL.
3. **One health response** is **Not a historical record**. It reports an observation at the time of the request, not the duration or impact of failures between requests.

### Not an End-to-End Checkout Test

A healthy JDBC contributor can tell you that its check succeeded. It does not show that the order schema matches the code, that a transaction can update inventory, or that the payment provider can accept a charge. Put end-to-end verification in a separate test or an external *synthetic check*, which issues a controlled request through the same entry point as a client. Do not charge a card or write a real order every time a kubelet asks whether the process is alive.

A probe on the main port still has a narrower view than a customer. The kubelet does not have to go through the public ingress, the network entry point that routes external traffic to the Service. A broken ingress rule or expired public certificate can take checkout offline while both Pod probes stay green.

### Not an Access-Control Policy

`show-details: never` does not prevent callers from seeing that an instance exists or that it has changed state. It also does not protect endpoints you expose separately. Keep management exposure to a short list, restrict who can reach that listener, and apply authentication and authorization if you make it reachable remotely. Grant any unauthenticated probe exception only where the probe requires it.

### Not an Incident Timeline

One `UP` response does not disprove an outage. One `DOWN` response does not measure lost orders. Health checks are sampled and scoped; a ten-second failure can happen between checks, and a contributor can be `UP` while checkout's request failures climb. Use request outcomes to assess customer impact and probe events to explain routing changes and restarts. Those are related observations, not interchangeable ones.

**Key points**
- A successful probe checks a narrow contract, not a customer journey.
- Hiding details limits disclosure; it does not restrict access.
- Use health for immediate decisions and other observations for incident history.

## Putting It All Together

Verify the contract in the deployment, not just in a local response body. Assume the Deployment is named `checkout` in namespace `shop`. Use the Deployment to inspect the applied probe paths and use one of its Pods to inspect probe events and restart counts. Replace the Pod name with one returned by `kubectl get pods`.

```bash
kubectl -n shop describe deployment checkout
kubectl -n shop get pods
kubectl -n shop describe pod <checkout-pod-name>
kubectl -n shop port-forward pod/<checkout-pod-name> 18080:8080
```

From another terminal, check the exact paths on the main port. `-i` matters because a JSON body alone does not show whether the response would fail a Kubernetes probe. Test the loopback management endpoint separately from inside the Pod's network namespace. A local port-forward helps verify the application response; it does not prove what the kubelet or an external client can reach.

```bash
curl --noproxy '*' -i http://127.0.0.1:18080/livez
curl --noproxy '*' -i http://127.0.0.1:18080/readyz
```

In a test environment, exercise one failure at a time. First, make the shared PostgreSQL dependency unavailable in checkout's database-enabled configuration. Then, with PostgreSQL restored, start one replica without its routing snapshot if that check is included in readiness. These two failures should have different effects. Observe long enough to cross the configured failure thresholds, and check the actual Pod state rather than inferring it from one HTTP request.

```mermaid
flowchart TD
    V["Verify checkout in a test environment"] --> D["Shared PostgreSQL unavailable"]
    V --> S["One replica starts without a required snapshot"]
    D --> X["Diagnostic check fails without a restart"]
    S --> Y["Replica remains unready without a restart"]
    Y --> R["Install snapshot and verify readiness"]
```

1. **Verify checkout in a test environment** begins with healthy Pods and known probe configuration. Record current readiness and restart counts so you can distinguish a new effect from earlier events.
2. With **Shared PostgreSQL unavailable**, the expected outcome is **Diagnostic check fails without a restart** if the JDBC health contributor is configured and its check finishes. `/livez` must stay successful. With no database check in readiness, `/readyz` should stay successful as long as the serving path can still answer. If the probe times out during this exercise, investigate whether database waits are starving the main server.
3. When **One replica starts without a required snapshot**, the expected outcome is **Replica remains unready without a restart** if `checkoutRouting` is in its readiness group. Its readiness endpoint should return `503`, while its liveness endpoint still returns `200`.
4. **Install snapshot and verify readiness** checks that the same replica can become ready. The loader publishes a valid snapshot, `/readyz` returns `200`, and the kubelet marks the instance ready for the first time without having to replace the container.

Before shipping, write the expected action next to each check: restart this process, stop routing to this instance, or ask an operator to investigate. If a check has no clear action, it does not belong on a probe path. The production goal is not to keep every health response green. It is to make each failure produce the response that helps.

**Key points**
- Validate HTTP status, Pod readiness, and restart count independently.
- Test a shared dependency failure and an instance-local failure separately.
- Confirm recovery, not just detection: the right instances should return to service without a restart.
