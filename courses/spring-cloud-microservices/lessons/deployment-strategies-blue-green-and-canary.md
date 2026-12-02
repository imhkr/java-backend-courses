# Deployment Strategies: Blue-Green and Canary

The order service runs as one Kubernetes Deployment behind one Service. On a Tuesday morning the pipeline runs `kubectl set image` and ninety seconds later every pod serves version 4.8.0. Then the alerts start: a null pointer in the tax calculation, thrown on every checkout that uses a saved card. No old-version pods remain to take traffic immediately. Saved-card checkouts fail, and without a warm fallback the team must restore healthy capacity rather than simply redirect traffic.

The rollback, `kubectl rollout undo`, is fast, but not free. Pods are replaced again, so for two minutes the service runs at half capacity on a morning when it least wants that. The real cost is the decision the team could not make: they had no way to give the new code a small audience and watch it before giving it the whole store.

Three weeks later the same team ships 4.9 differently. The pipeline creates a second Deployment labelled `version: green` beside the existing `version: blue`, and gives it zero traffic. Once green passes its readiness probe and a direct smoke test, the router sends 5 percent of real checkouts to it. A dashboard compares error rate and p99 latency between the two versions for fifteen minutes, then the weight goes to 25, then 50, then 100. Blue is scaled down the next morning. When green misbehaves at 5 percent, the fix is one number, not a fleet restart.

Three terms carry the rest of this lesson. A **slot** is one complete, independently deployable copy of the service with its own pods and its own version. A **weight** is the fraction of requests the router sends to a slot, expressed as a percentage. A **readiness probe** is a check the kubelet runs to determine whether a container is ready. This lesson uses HTTP; Kubernetes also supports TCP, exec, and gRPC probes. A matching pod can be listed in an EndpointSlice before it is eligible for ordinary Service traffic.

**A blue-green deployment keeps two complete slots alive and moves the whole weight between them, while a canary deployment moves the weight in measured steps and promotes only while the numbers hold.**

## One Switch, Two Speeds

A deploy changes two things at once: the code that runs, and how many customers see it. Traditional rolling updates couple them: as replacement pods become ready and endpoint updates propagate, they become eligible for traffic without a separate traffic-weight decision. If the new code is wrong, the blast radius grows with the rollout speed. Blue-green and canary both break that coupling, in different ways.

Blue-green buys a fast, total switch at the price of a second full stack. You deploy green, test it while it sits at weight 0, then move 100 percent of traffic in one step. The cutover and rollback each require one desired-route change. Proxies apply it asynchronously, and requests already routed can continue on the previous version. The cost is real: you need capacity for both slots. In this example they share a database, so schema and data changes must remain compatible with both versions while both can serve or be restored by a routing rollback.

Canary buys evidence at the price of time. You move weight in steps, and you only move to the next step when a gate — a rule over live measurements — says the new version is not worse. The gate is the whole design. Without a gate, a canary is just a slow rollout.

```mermaid
flowchart TD
    A["Image built and pushed"] --> B{"Shared schema changes?"}
    B -->|"yes"| C["Apply any required compatible expansion"]
    B -->|"no"| D{"Need evidence from a small production cohort?"}
    C --> D
    D -->|"no, one cutover chosen"| E["Blue-green: switch green from 0 to 100"]
    D -->|"yes"| F["Canary: apply initial partial weight"]
    E --> G["Observe at full load; keep blue warm"]
    F --> H{"Current-weight gate: sample, errors, p99"}
    H -->|"insufficient data within deadline"| H
    H -->|"passes"| I["Raise green weight"]
    I -->|"below 100"| H
    I -->|"at 100"| G
    H -->|"abort condition"| J["Green to 0; keep blue serving"]
    G -->|"full-load objectives and rollback window met"| L["Scale blue down"]
    G -->|"abort condition while blue is viable"| J
```

1. `A` is the build stage's exit point: the image is in the registry and can be identified by digest. Deployment, compatibility checks, validation, and routing still follow.
2. `B` asks whether this release changes the database schema. This question comes first because it constrains everything else.
3. `C` applies any schema expansion required before the versions coexist. Backfill and read changes can be staged; incompatible cleanup waits until the old version is no longer a rollback target. A routing switch cannot undo writes.
4. `D` asks whether you need evidence from a limited production cohort before broad exposure. Either strategy can roll back in one routing change if blue has healthy capacity and remains compatible.
5. `E` is blue-green: two slots, weight 0 or 100, rollback by moving the number.
6. `F` is canary: the same two slots, but the weight walks up in steps you choose.
7. `G` observes green at full load, without relying on live blue traffic for comparison. Keep blue warm through the agreed rollback window.
8. `H` evaluates sample sufficiency, error rate, and latency at the current partial weight; insufficient evidence can hold the step until its deadline.
9. `I` raises the weight after a pass. Start a fresh gate window at another partial weight, or begin full-load observation at 100 percent.
10. `J` aborts by returning green to zero and restoring traffic to viable blue capacity.
11. `L` retires blue once the full-load criteria and agreed rollback window are satisfied.

The comparison that matters when you choose:

| Question | Blue-green | Canary |
|---|---|---|
| How much traffic moves at once | One full cutover | One partial share at a time |
| Time to full rollout | Readiness and validation, then cutover and propagation | Readiness and validation, then observation at each step |
| Extra capacity | Green must be ready for full load at cutover | Green must be ready for each next step, including full load |
| Routing rollback | Restore the old route if blue remains viable | Restore the old route if blue remains viable |
| Evidence before broad exposure | Pre-cutover validation | Pre-cutover validation plus measurements at partial weight |

**Key points**
- Blue-green decouples the switch from the rollout; canary decouples the promotion from hope.
- Neither strategy touches the database, so schema compatibility is a precondition.
- A canary without an evidence-based promotion decision limits exposure temporarily but does not use the observations to decide whether to proceed.

## The Switch Is Just a Number: Modelling It in Code

Istio owns the effective routing weights. This example models desired percentages in an immutable local snapshot; it does not configure Istio or determine application readiness. The example requires a total of 100 by convention. Istio interprets route weights proportionally rather than dropping an unassigned remainder.

```java
package com.example.deploy;

public record ReleaseSlot(String name, int weight) {

    public ReleaseSlot {
        if (name == null || name.isBlank()) {
            throw new IllegalArgumentException("slot name is required");
        }
        if (weight < 0 || weight > 100) {
            throw new IllegalArgumentException("weight must be 0..100: " + weight);
        }
    }
}
```

```java
package com.example.deploy;

import java.util.List;

public record TrafficPlan(List<ReleaseSlot> slots) {

    public TrafficPlan {
        slots = List.copyOf(slots);                       // the caller can never mutate the plan afterwards
        long total = slots.stream().mapToLong(ReleaseSlot::weight).sum();
        // This example validates only the total, not uniqueness or slot count.
        if (total != 100) {
            throw new IllegalArgumentException("weights must sum to 100, got " + total);
        }
    }

    public int weightOf(String slot) {
        return slots.stream()
                .filter(s -> s.name().equals(slot))
                .mapToInt(ReleaseSlot::weight)
                .findFirst()
                .orElse(0);
    }
}
```

The validation in the compact constructor runs once, at construction, and every reader then trusts the object. This is the difference between a plan that is checked where it is read (every request, every thread) and one that is checked where it is written (once, on a rollout step).

```java
package com.example.deploy;

import org.springframework.boot.context.properties.ConfigurationProperties;

import java.time.Duration;

@ConfigurationProperties(prefix = "release")
public record ReleaseProperties(int step, long minRequests, double maxErrorRate, Duration soak) {

    public ReleaseProperties {
        if (step <= 0 || step > 50) {
            throw new IllegalArgumentException("release.step must be 1..50");
        }
        if (minRequests < 0) {
            throw new IllegalArgumentException("release.min-requests must not be negative");
        }
        if (!Double.isFinite(maxErrorRate) || maxErrorRate < 0 || maxErrorRate > 1) {
            throw new IllegalArgumentException("release.max-error-rate must be 0..1");
        }
        if (soak == null || soak.isNegative()) {
            throw new IllegalArgumentException("release.soak must be a non-negative duration");
        }
    }
}
```

```java
package com.example.deploy;

import org.springframework.stereotype.Component;

import java.util.List;
import java.util.concurrent.atomic.AtomicReference;

@Component
public class TrafficPlanRegistry {

    private final AtomicReference<TrafficPlan> current;

    public TrafficPlanRegistry() {
        this.current = new AtomicReference<>(new TrafficPlan(List.of(
                new ReleaseSlot("blue", 100),
                new ReleaseSlot("green", 0))));
    }

    public TrafficPlan current() {
        return current.get();
    }

    public TrafficPlan shift(String slot, int weight) {
        if (!slot.equals("blue") && !slot.equals("green")) {
            throw new IllegalArgumentException("unknown slot: " + slot);
        }
        String other = slot.equals("blue") ? "green" : "blue";
        TrafficPlan next = new TrafficPlan(List.of(
                new ReleaseSlot(slot, weight),
                new ReleaseSlot(other, 100 - weight)));
        current.set(next);                                 // one volatile write; readers see whole plans only
        return next;
    }
}
```

`AtomicReference` matters here for a specific reason: a reader must never observe a half-updated plan, where blue is already 90 and green is still 0. Publishing a new immutable object with one `set` gives every reader either the old plan or the new one, never a mixture.

```java
package com.example.deploy;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/internal/rollout")
public class RolloutController {

    private final TrafficPlanRegistry registry;

    public RolloutController(TrafficPlanRegistry registry) {   // constructor injection
        this.registry = registry;
    }

    @GetMapping
    public TrafficPlan plan() {
        return registry.current();
    }

    @PutMapping("/{slot}/{weight}")
    public TrafficPlan move(@PathVariable("slot") String slot, @PathVariable("weight") int weight) {
        return registry.shift(slot, weight);
    }
}
```

```java
package com.example.deploy;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationPropertiesScan;

@SpringBootApplication
@ConfigurationPropertiesScan
public class OrderServiceApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderServiceApplication.class, args);
    }
}
```

```yaml
server:
  port: 8080
  shutdown: graceful

spring:
  application:
    name: order-service
  lifecycle:
    timeout-per-shutdown-phase: 20s

management:
  endpoint:
    health:
      probes:
        enabled: true
      group:
        readiness:
          include: readinessState,db
  endpoints:
    web:
      exposure:
        include: health,info,metrics

release:
  step: 10
  min-requests: 200
  max-error-rate: 0.02
  soak: 5m
```

Boot turns on the `/actuator/health/liveness` and `/actuator/health/readiness` groups automatically when it detects that it is running on Kubernetes. `management.endpoint.health.probes.enabled: true` turns them on in every environment, including local runs, so the same paths the Kubernetes probes call are always there. The readiness group uses `readinessState` to report whether Boot is accepting traffic. The `db` entry requires a configured DataSource and an enabled `db` health contributor; omit it in a standalone sample without those prerequisites. With `db` included, accepting traffic is necessary but not sufficient for group `UP`.

```mermaid
classDiagram
    class ReleaseSlot {
        +String name
        +int weight
    }
    class TrafficPlan {
        +List slots
        +weightOf(String) int
    }
    class TrafficPlanRegistry {
        +current() TrafficPlan
        +shift(String, int) TrafficPlan
    }
    class RolloutController {
        +plan() TrafficPlan
        +move(String, int) TrafficPlan
    }
    class ReleaseProperties {
        +int step
        +long minRequests
        +double maxErrorRate
        +Duration soak
    }
    TrafficPlan o-- "1..*" ReleaseSlot
    TrafficPlanRegistry --> TrafficPlan : current snapshot
    RolloutController --> TrafficPlanRegistry : constructor dependency
```

1. `ReleaseSlot` is the smallest unit: a name and a weight, validated on construction.
2. `TrafficPlan` holds an unmodifiable list of one or more immutable slots whose weights sum to 100. The aggregation arrow `o--` does not imply exclusive ownership. The registry creates two entries, but the constructor does not require exactly two.
3. `weightOf` reads a slot's share without exposing the list for mutation.
4. `TrafficPlanRegistry` holds the current plan in an `AtomicReference` and produces the next one on `shift`.
5. `ReleaseProperties` binds the step size, sample floor, error-rate ceiling, and soak duration from `release.*`. No shown consumer uses these settings.
6. `RolloutController` exposes a local example: `GET` reads this JVM's plan, and `PUT` replaces it with a new snapshot. Neither operation changes the Istio route.
7. The dependency arrow from `RolloutController` to `TrafficPlanRegistry` is the constructor parameter; nothing is looked up by name at run time.

**Key points**
- Make the plan an immutable record that rejects totals other than 100, and validate it once at write time.
- Publish plan changes with a single `AtomicReference.set` so no reader sees a partial step.
- Use the local model to illustrate immutable snapshots. A real rollout needs an authoritative route and data-plane measurements; this registry does not synchronize either.

## Under the Hood

The interesting part of a blue-green or canary deploy is not the YAML. It is the gap in time between "the new pod exists" and "the new pod may receive traffic", and every step that fills that gap has to agree. Here is a real path for the green slot, with Istio as the router.

```mermaid
sequenceDiagram
    participant E as Pipeline
    participant A as Kubernetes API server
    participant C as Kubernetes workload controllers
    participant S as Scheduler
    participant K as Kubelet
    participant B as Green Boot application
    participant P as EndpointSlice controller
    participant I as istiod
    participant V as Routing Envoy
    E->>A: Apply green Deployment
    A->>A: Validate and persist accepted Deployment in etcd
    A-->>C: Workload watch events
    C->>A: Reconcile Deployment to ReplicaSet to Pod
    A-->>S: Watch event for unscheduled Pod
    S->>A: Bind Pod to a node
    A-->>K: Watch event for assigned Pod
    K->>B: Start container through container runtime
    B->>B: onRefresh creates Tomcat with connectors detached
    B->>B: Initialize remaining non-lazy singletons
    B->>B: finishRefresh starts web server lifecycle and opens 8080
    opt Probe arrives before Boot accepts traffic
        K->>B: GET /actuator/health/readiness
        B-->>K: 503 OUT_OF_SERVICE with default mapping
    end
    B->>B: Complete runners and publish ACCEPTING_TRAFFIC
    K->>B: GET /actuator/health/readiness
    B-->>K: 200 UP if readiness group is healthy
    K->>A: Report Pod status
    A-->>P: Watch event for Pod status
    P->>A: Reconcile Service EndpointSlice conditions
    A-->>I: Watch event for EndpointSlice update
    I-->>V: Distribute updated endpoint data over xDS
    E->>A: Patch VirtualService to blue 90, green 10
    A-->>I: Watch event for VirtualService update
    I-->>V: Distribute updated route over xDS
    V->>B: Forward a matching HTTP request selected for green
```

1. `E->>A`: the pipeline submits the Deployment. Acceptance records desired state; it does not start a container.
2. `A->>A`: the API server validates and persists the accepted change in etcd. The resource version reflects the stored revision; it is not evidence that reconciliation finished.
3. `A-->>C`, `C->>A`, `A-->>S`, `S->>A`, `A-->>K`: the Deployment controller reconciles a ReplicaSet, the ReplicaSet controller creates Pods, the scheduler records a node binding through the API, and that node's kubelet observes the assignment.
4. `K->>B`: the kubelet pulls the image and starts the container, which runs `main` and calls `SpringApplication.run`.
5. `B->>B`: during `refresh()`, `ServletWebServerApplicationContext.onRefresh()` creates embedded Tomcat and its connectors are detached during initialization. The context then initializes the remaining non-lazy singletons. `createBean` and `doCreateBean` are on `AbstractAutowireCapableBeanFactory`'s ordinary bean-creation path. The HTTP connector is not accepting connections yet.
6. `B->>B`: during `finishRefresh()`, `WebServerStartStopLifecycle` starts the web server and its connectors, making 8080 reachable. Lazy beans can still be created later, and an HTTP readiness probe can continue to fail after the port opens.
7. `K->>B`: the configured probe calls `/actuator/health/readiness` at the configured interval. Before the port opens the request fails to connect. After it opens, but before Boot accepts traffic, `readinessState` contributes `OUT_OF_SERVICE`, which maps to 503 by default; the group can also be `DOWN` because of another contributor.
8. `B-->>K`: after startup runners complete, Boot publishes `ACCEPTING_TRAFFIC`. The next probe receives 200 with `UP` if the whole readiness group is healthy.
9. `K->>A`: the kubelet reports Pod status, including readiness. The probe contributes to Pod readiness; it does not block direct pod access or override Service configurations that publish unready addresses.
10. `A-->>P`, `P->>A`, `A-->>I`, `I-->>V`: the EndpointSlice controller reflects endpoint conditions for the Service, and istiod observes the updates and distributes endpoint data to relevant proxies. The Service's EndpointSlice can list an address before it is ready; the Istio subset is derived from workload labels. Where kube-proxy implements the Service data path, it uses the node's configured proxy mode.
11. `E->>A`: the pipeline updates the VirtualService to blue 90 and green 10. This commits desired route state independently of the Deployment; it does not confirm the cutover in the data plane.
12. `A-->>I`, `I-->>V`: istiod observes the route change and distributes xDS configuration to the relevant Envoy proxies. For a matching HTTP request, an updated proxy selects a subset cluster according to the route weights, then load-balances to an eligible endpoint in that cluster.
13. `V->>B`: after the update, a matching HTTP request has roughly a 10 percent chance of selecting the green subset, not a guaranteed ten in each hundred or ten to one pod. In-flight requests and established streams are not rerouted. A new HTTP request on a reused downstream connection can still use the updated route.

```yaml
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: order-service
  namespace: shop
spec:
  hosts:
    - order-service
  http:
    - route:
        - destination:
            host: order-service
            subset: blue
          weight: 90
        - destination:
            host: order-service
            subset: green
          weight: 10
```

The VirtualService is the weight; a DestinationRule defines what `blue` and `green` mean in terms of pod labels. Applying the changed weight updates desired state. A Git commit records routing intent if Git owns that state; proxy status and request telemetry show what took effect.

### See It Yourself

Watch the endpoint membership rather than guessing it:

```bash
kubectl -n shop get endpointslices -l kubernetes.io/service-name=order-service -w
```

Watch each endpoint's `conditions.ready`, `conditions.serving`, and `conditions.terminating`, for example by adding `-o yaml`. The address can remain listed through readiness and termination transitions. Pair that with the probe's own view, from inside the pod:

```bash
kubectl -n shop exec deploy/order-service-green -- curl -s localhost:8080/actuator/health/readiness
```

which prints `{"status":"UP"}` only after the port is open and the readiness state is accepting traffic. To see the transition itself, set `logging.level.org.springframework.boot.availability=DEBUG` and restart: each availability state change is logged as the application moves through startup. In a debugger, put a breakpoint on `AbstractApplicationContext#finishRefresh` (the servlet web server context does not override it), or directly on `WebServerStartStopLifecycle#start`. Stepping through the lifecycle processor's `onRefresh` reaches `WebServerStartStopLifecycle.start`, and only after that will the port answer. For the router side, `kubectl -n shop exec deploy/order-service-blue -- curl -s localhost:15000/clusters` dumps the Envoy clusters, where each subset shows its endpoint count.

**Key points**
- The port opens in `finishRefresh()`, after eager singleton initialization. Actuator readiness can still reject requests while startup runners finish.
- Pod readiness is reflected in Service endpoint conditions; the route weight is separate desired state that propagates asynchronously.
- For this matching HTTP mesh route, Envoy selects a subset and upstream endpoint. The route weight is not a kube-proxy setting.

## Production Concerns and Pitfalls

### The Database Is the Part You Cannot Switch

In this example both versions share PostgreSQL. Dropping a column blue still uses makes blue incompatible. For this replacement, add the new column, establish a compatibility bridge that captures writes from both versions, backfill and verify, and only then switch reads. Keep the old representation current through the rollback window; drop it only when no active version or rollback target needs it.

```sql
-- expand: safe while blue ignores the column entirely
ALTER TABLE orders ADD COLUMN tax_amount_minor BIGINT;

-- contract: only after no active code or supported rollback target needs tax_amount
ALTER TABLE orders DROP COLUMN tax_amount;
```

A blue-green switch cannot undo a `DROP COLUMN`. The strategy protects your request path, not your data.

### Drain Traffic, Do Not Kill It

Removing a pod from the endpoint list does not close the connections already open to it. In-flight requests and active HTTP/2 streams can continue on existing connections and can be cut off if the pod exits early. Boot graceful shutdown gives active requests time to finish. The `preStop` hook runs before the termination signal, inside the same pod grace budget. Budget for the hook plus application shutdown across its phases, any relevant sidecar work, and margin.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-service-green
  namespace: shop
spec:
  replicas: 4
  selector:
    matchLabels:
      app: order-service
      version: green
  template:
    metadata:
      labels:
        app: order-service
        version: green
    spec:
      terminationGracePeriodSeconds: 30
      containers:
        - name: order-service
          image: registry.example.com/order-service:4.9.0
          ports:
            - containerPort: 8080
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: 8080
            periodSeconds: 5
          lifecycle:
            preStop:
              exec:
                command: ["sh", "-c", "sleep 5"]
```

The five-second `preStop` sleep is illustrative. It gives routing updates a head start while the process can still serve, but does not guarantee propagation or prevent dropped requests. Validate the delay and total grace budget in the deployed mesh, and ensure the image provides `sh` and `sleep` for this exec hook.

### Gate on Measurements, Not on Hope

The naive gate asks whether any error was seen. On a quiet canary that answers "no" because almost no requests arrived.

```java
package com.example.deploy;

public class CanaryGateNaive {

    public boolean shouldPromote(long requests, long errors) {
        return errors == 0;   // wrong: 3 requests, 0 errors, promoted anyway
    }
}
```

The code below is a local example: it checks elapsed time since construction, cumulative request count, and an absolute error-rate ceiling. It does not compare blue, check p99, aggregate pods, or reset when weights change. For a production gate, start a fresh window after each weight takes effect and compare aggregated, same-window measurements against baseline and absolute limits.

```java
package com.example.deploy;

import java.time.Duration;
import java.time.Instant;
import java.util.concurrent.atomic.LongAdder;

public class CanaryGateMeasured {

    private final LongAdder requests = new LongAdder();
    private final LongAdder errors = new LongAdder();
    private final Instant startedAt = Instant.now();
    private final long minRequests;
    private final double maxErrorRate;
    private final Duration soak;

    public CanaryGateMeasured(long minRequests, double maxErrorRate, Duration soak) {
        this.minRequests = minRequests;
        this.maxErrorRate = maxErrorRate;
        this.soak = soak;
    }

    public void record(boolean failed) {
        requests.increment();
        if (failed) {
            errors.increment();
        }
    }

    public boolean readyToPromote() {
        if (Duration.between(startedAt, Instant.now()).compareTo(soak) < 0) {
            return false;                                  // too early to judge anything
        }
        long seen = requests.sum();
        if (seen < minRequests) {
            return false;                                  // not enough traffic to decide
        }
        return (double) errors.sum() / seen <= maxErrorRate;
    }
}
```

`LongAdder` can reduce update contention, but its sums are not atomic snapshots and the separate request and error sums can describe different points in time. Use this as a local illustration, not a coherent fleet-wide gate. Record completed outcomes and evaluate matching closed windows in the rollout controller or metrics system.

```mermaid
stateDiagram-v2
    [*] --> Deployed
    Deployed --> Warming: green capacity is ready at weight zero
    Warming --> Canary: smoke passes; apply initial weight and start observation
    Canary --> Canary: insufficient evidence; hold within deadline
    Canary --> Canary: gate passes; raise to next partial weight and restart observation
    Canary --> Aborted: abort condition; restore blue traffic
    Canary --> FullLoad: partial gate passes; apply weight 100
    FullLoad --> Aborted: full-load abort condition; restore viable blue
    FullLoad --> Promoted: full-load gate and rollback window satisfied
    Aborted --> [*]
    Promoted --> [*]
```

1. `Deployed` means the green workload has been submitted at weight zero; its pods need not be running yet.
2. `Warming` means enough green capacity is ready for smoke testing, with no production HTTP traffic through this route.
3. `Canary` begins after smoke testing when the first nonzero weight takes effect. That is when the production observation window starts.
4. At a partial weight, insufficient evidence holds the weight. A pass permits the next step and a new window. The shown `release.step` is not wired into this process.
5. `Aborted` restores traffic to viable blue capacity. Green can remain up for investigation.
6. `FullLoad` observes green at 100 percent against absolute objectives and a comparable saved baseline; blue no longer supplies a live production control.
7. `Promoted` ends the rollout after the full-load criteria and rollback window are satisfied. The end marker does not shut down green.

### Compare the Right Signal

Error rate alone can miss a slower canary. A p99 regression can contribute to pool saturation and caller timeouts. Keep slot or version identity in the telemetry so the gate can compare the two populations. If it cannot distinguish them, hold promotion rather than treating the data as evidence of a pass.

**Key points**
- Expand-migrate-contract keeps one schema valid for two versions; a switch cannot undo a destructive migration.
- During pod termination, graceful shutdown, a validated drain delay, and sufficient total grace reduce dropped requests; they do not guarantee none.
- Require enough observations and an appropriate time window. Use comparable blue measurements at partial weight and absolute objectives plus a representative saved baseline at full weight.

## What Blue-Green and Canary Are NOT

```mermaid
flowchart TD
    A["Route weights"] --> B["Subset selection"]
    B --> G["Eligible endpoint and its application version"]
    G --> C["Request outcome"]
    D["Shared database schema and data"] --> E["Compatibility with the selected version"]
    E --> C
    F["Dependency health and version-specific usage"] --> C
```

1. `A` to `B` sets the relative traffic share for each subset.
2. `B` to `G` separates endpoint selection from the weight; `G` to `C` shows that the selected version's code can affect the outcome.
3. `D` to `E` shows that both versions must remain compatible with the shared schema and data, regardless of what runs the migration.
4. `E` to `C` shows that a migration can break either or both versions. A route change can help only if the target version still works; it cannot undo the migration.
5. `F` to `C` shows that dependencies also affect outcomes. Shifting traffic may help if versions use dependencies differently, but it does not repair a failing dependency.

### Not a Rollback for Your Database

Weight is traffic. Rows are data. Once a green pod has written a value in the new format, moving the weight back to blue does not move the data back with it. When versions overlap or remain rollback targets, keep the state they write compatible with the versions that may read it. Reversing effects, where possible, requires a separate repair or compensating action.

### Not a Replacement for Tests

Five percent of production traffic is a test with a very expensive failure mode. Prefer testing under real load in a staging slot with the same probe, gate and dashboard, then let canary catch what production traffic shapes expose: unusual payloads, clock skew, regional latency.

### Not Free

Blue-green needs capacity for two slots and an operator who remembers to scale the old one down. A measured canary adds observation time and needs telemetry that distinguishes its traffic from the baseline, for example by slot or version. The two versions can share configuration where it remains compatible. Both need a team that watches during the rollout, which is the cost people forget when they schedule deploys at the end of the day.

**Key points**
- A route changes which version receives traffic. It does not repair shared data or dependencies, which can affect either or both slots.
- Canary is a safety net for the unknown, not a substitute for known-good tests.
- Canary limits initial traffic exposure; blue-green exposes all matching traffic at cutover but preserves a warm fallback if blue remains viable.

## Putting It All Together

Blue-green and canary share preparation and retirement steps. They differ in how they route production traffic and what evidence they collect before full exposure.

```mermaid
flowchart LR
    A["Build and push 4.9"] --> B["Deploy green at weight 0"]
    B --> C["Readiness goes UP"]
    C --> D["Smoke test the green pod"]
    D --> E["Weight 10"]
    E --> F{"Gate passes?"}
    F -->|"yes"| G["Weight 50, then 100"]
    F -->|"no"| H["Weight 0, keep blue"]
    G --> I["Soak, scale blue down"]
```

1. `A` produces an image that the Deployment references by digest, or by a tag the registry enforces as immutable. A version tag like `4.9.0` can be re-pushed just like `latest`, so only a pinned reference makes a rollback unambiguous.
2. `B` creates the green slot with weight 0, so it is running but invisible to customers.
3. `C` waits for readiness: the port is open, the database is reachable, the state is accepting traffic.
4. `D` calls the green pod directly, bypassing the router, to catch configuration errors before any customer does.
5. `E` applies the first nonzero weight, typically 5 to 10 percent, and starts the soak clock.
6. `F` evaluates the measured gate against the baseline slot.
7. `G` promotes in steps, re-evaluating after each one.
8. `H` aborts: weight returns to 0 and blue continues to serve untouched.
9. `I` keeps green at full weight through a business cycle before blue is scaled down, so rollback stays a number for a day, not a redeploy.

The order matters more than the tooling. Readiness before weight, weight before measurement, measurement before promotion, and scale-down last. Failures can span several steps. Check readiness, endpoint eligibility, effective proxy configuration, and measured outcomes separately. A later regression may reflect a load pattern the gate did not see, a new dependency problem, or an earlier signal the gate missed.

**Key points**
- Build, deploy at zero, verify readiness and capacity, smoke-test, then use one cutover or gated weighted steps.
- Verify both desired and effective routing, along with the health signals for the current stage.
- Retain viable blue capacity through the agreed full-load observation and rollback window.
