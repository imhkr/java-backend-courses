# Health Checks and Probes

Three copies of the Orders service run in Kubernetes. Each runs in a Pod, the unit Kubernetes schedules on a machine. Each copy can look up dispatch estimates in memory, but all three use the same PostgreSQL database for other operations. They share one health URL that reports a failure whenever the database is unreachable.

During a database outage, the kubelet, the Kubernetes agent on each machine, calls that URL and treats the failure as a reason to restart Orders. Restarting Orders cannot repair PostgreSQL. Now every copy has to rebuild its in-memory catalog, and an outage that affected database-backed operations also takes down dispatch estimates.

The fix is to separate two decisions. **Liveness** asks whether restarting this instance could recover it. **Readiness** asks whether this instance should receive traffic now. The team gives each decision its own URL and keeps the shared database out of the restart decision.

The team also adds a **startup probe**, which gives a new container time to initialize before Kubernetes begins its regular checks. All three probes use the same port as the dispatch API, so a response from a separate monitoring port cannot hide a failure on the application port.

**A health check reports a specific condition, and a probe is a periodic test that uses the result to decide whether to wait, route traffic, or restart a container.**

## Three Checks, Three Decisions

The question to ask about any check is: **What should happen when it fails?** If the answer is “tell the on-call engineer that PostgreSQL is down,” you need a diagnostic signal, not a liveness check. The same status can be useful to a human and harmful as an instruction to restart every replica.

Spring Boot Actuator provides HTTP endpoints for health checks. A **health indicator** computes one result, such as whether the local dispatch catalog is usable. A **health group** selects indicators and combines their results into a single status. Orders uses two groups: one for liveness and one for readiness. Kubernetes uses those two URLs to make three decisions.

```mermaid
flowchart TD
    A["New Orders container"] --> B["Startup probe calls readyz"]
    B -->|"Failure budget spent"| C["Kubelet restarts container"]
    B -->|"Success"| D["Regular probes begin"]
    D --> E["Liveness probe calls livez"]
    D --> F["Readiness probe calls readyz"]
    E -->|"Repeated failure"| C
    F -->|"Success"| G["Pod eligible for traffic"]
    F -->|"Repeated failure"| H["Pod not eligible for traffic"]
```

1. **New Orders container** starts with no catalog. **Startup probe calls readyz** to give that instance time to finish initialization.
2. If the startup **Failure budget spent** branch is taken, **Kubelet restarts container**. Orders uses the readiness URL here because its startup requirement is local and a restart is an acceptable recovery action.
3. On startup **Success**, **Regular probes begin**. The startup probe has finished its job for this container run.
4. **Liveness probe calls livez** to test whether the instance should stay running. A success leaves it alone; **Repeated failure** leads to **Kubelet restarts container**.
5. **Readiness probe calls readyz** to test whether the instance should handle new traffic. **Success** makes the **Pod eligible for traffic** if its other readiness requirements are met. **Repeated failure** makes the **Pod not eligible for traffic** through an ordinary Kubernetes Service, the stable network address in front of the Pods. The container keeps running.

The distinction matters on a cold start. Orders can have a working HTTP listener and still lack a usable catalog. Kubernetes must not send ordinary traffic to it yet. Once Orders is ready, a temporary readiness failure likewise need not erase its in-memory state: remove the Pod from routing, let it recover, and admit it again.

Choosing the startup URL deserves the same care as choosing the liveness URL. If `/readyz` depended on PostgreSQL, pointing the startup probe there would bring database-triggered restarts back for new containers. Use `/livez` as the startup target in that design, and give local initialization its own bounded failure policy. The sample can use `/readyz` because the only application-specific requirement is a local catalog.

**Key points**
- Choose a probe by the recovery action you want, not by the name of a dependency.
- Startup gates the regular probes; liveness controls restarts; readiness controls traffic eligibility.
- A startup probe can cause restarts too, so its target must be safe to fail.

## Build the Orders Health Contract

Orders serves `GET /dispatch-days/express`. It can answer only after it has validated and installed its catalog. The health indicator and the request handler read the same catalog, so the check cannot turn green on the strength of a separate flag while the data is still missing.

```mermaid
flowchart LR
    A["Configured dispatch days"] --> B["Local dispatch catalog"]
    B --> C["Dispatch API"]
    B --> D["Catalog indicator"]
    D --> F["Readiness group"]
    E["Boot readiness indicator"] --> F
```

1. **Configured dispatch days** supplies the values. **Local dispatch catalog** validates them and publishes a complete, read-only copy as one update.
2. **Dispatch API** reads that copy to answer requests, rather than consulting a second source of dispatch data.
3. **Catalog indicator** reads the same copy and reports whether it exists. Its result goes into **Readiness group**.
4. **Boot readiness indicator** contributes the application’s lifecycle state to **Readiness group**. A catalog alone is not enough: Boot must also be accepting traffic.

Use the Spring Boot parent to manage dependencies. This example needs the servlet web and Actuator starters, but no database or security starter. The PostgreSQL outage is the design motivation; the dispatch lookup deliberately needs no database connection.

`pom.xml`:

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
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

Put the Java files in `src/main/java/com/example/orders`. The application registers `DispatchProperties`, a record that binds configuration under `orders.dispatch`.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.EnableConfigurationProperties;

@SpringBootApplication
@EnableConfigurationProperties(DispatchProperties.class)
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}
```

```java
package com.example.orders;

import java.util.Map;

import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties("orders.dispatch")
public record DispatchProperties(Map<String, Integer> days) {
}
```

An `ApplicationRunner` is a callback Boot invokes after the application context starts but before it announces that the application is ready. `LocalDispatchCatalog` uses that callback to validate the configured days. The empty map is an explicit “not installed” state; an empty catalog is not valid for this service.

```java
package com.example.orders;

import java.util.Map;

import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.stereotype.Component;

@Component
public final class LocalDispatchCatalog implements ApplicationRunner {

    private final DispatchProperties properties;
    private volatile Map<String, Integer> active = Map.of();

    public LocalDispatchCatalog(DispatchProperties properties) {
        this.properties = properties;
    }

    @Override
    public void run(ApplicationArguments arguments) {
        Map<String, Integer> configured = properties.days();
        if (configured == null || configured.isEmpty()
                || configured.values().stream()
                        .anyMatch(days -> days == null || days < 1)) {
            throw new IllegalStateException("Configure positive dispatch days");
        }
        active = Map.copyOf(configured); // Publish one immutable snapshot.
    }

    public Map<String, Integer> snapshot() {
        return active;
    }
}
```

A **snapshot** is the complete set of values visible to a reader at one instant. The `volatile` write publishes the new map to the HTTP request threads. Since the map is immutable, neither the indicator nor the handler needs to take a lock, and neither can observe a partly installed catalog. Invalid configuration fails startup instead of leaving a running container that can never serve a request.

```java
package com.example.orders;

import org.springframework.boot.health.contributor.Health;
import org.springframework.boot.health.contributor.HealthIndicator;
import org.springframework.stereotype.Component;

@Component("dispatchCatalog")
public final class DispatchCatalogHealthIndicator implements HealthIndicator {

    private final LocalDispatchCatalog catalog;

    public DispatchCatalogHealthIndicator(LocalDispatchCatalog catalog) {
        this.catalog = catalog;
    }

    @Override
    public Health health() {
        return catalog.snapshot().isEmpty()
                ? Health.outOfService().build() // Do not route here yet.
                : Health.up().build();
    }
}
```

The API enforces the same precondition. A client that calls this Pod directly can arrive before Kubernetes considers it ready, so the handler returns `503 Service Unavailable` if the catalog is missing. A missing service *in an installed catalog* is different: that request gets `404 Not Found`.

```java
package com.example.orders;

import java.util.Map;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public final class DispatchController {

    private final LocalDispatchCatalog catalog;

    public DispatchController(LocalDispatchCatalog catalog) {
        this.catalog = catalog;
    }

    @GetMapping("/dispatch-days/{service}")
    public ResponseEntity<Integer> dispatchDays(@PathVariable("service") String service) {
        Map<String, Integer> days = catalog.snapshot();
        if (days.isEmpty()) {
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).build();
        }
        Integer estimate = days.get(service);
        return estimate == null ? ResponseEntity.notFound().build()
                : ResponseEntity.ok(estimate);
    }
}
```

`src/main/resources/application.yml`:

```yaml
server:
  port: 8080

management:
  server:
    port: 8081
  endpoints:
    web:
      exposure:
        include: health
  endpoint:
    health:
      show-details: never
      show-components: never
      probes:
        enabled: true
        add-additional-paths: true # Probe the application port too.
      group:
        liveness:
          include: livenessState
        readiness:
          include: "readinessState,dispatchCatalog"

orders:
  dispatch:
    days:
      standard: 2
      express: 1
```

The management port serves `/actuator/health/liveness` and `/actuator/health/readiness`. The additional paths put `/livez` and `/readyz` on port `8080`, alongside the dispatch API. That choice means the probe competes for the same HTTP serving resources as real requests. A dedicated management port is useful for diagnosis, but a green result there does not prove the application port can accept and answer a request.

For this one-time load, Boot’s readiness state would already wait for the runner. The explicit catalog indicator makes the serving requirement visible and shows where to test it if installation later moves outside startup. If your application has no additional serving requirement, keep the built-in readiness group instead of adding an indicator that tells you nothing new.

**Key points**
- Put an application check in readiness only when its failure means this instance should stop receiving traffic.
- Read the same state from the health indicator and the business handler.
- Point Kubernetes at the application port when the probe must test the real serving path.

## Under the Hood

There are two timelines: startup builds the server and records whether Orders can serve; each incoming health request reads that state and computes a response. Keeping those timelines separate explains why a port can be open before a Pod is ready.

### From the main method to accepting traffic

1. `SpringApplication.run` starts a servlet application context. Actuator’s health auto-configuration makes the health contributors available through a `HealthContributorRegistry`. In this example, the registry gives the health endpoint named contributors for the catalog and the two built-in availability indicators. The configured groups identify which names to consult. Registering a contributor does not run its check.
2. During `onRefresh()`, Boot creates embedded Tomcat and removes its connectors, which are the components that accept network connections. `WebServerStartStopLifecycle` starts the web server during `finishRefresh()`, after eager singleton beans are built. The HTTP port can now accept connections. The runner has not yet installed the catalog.
3. After the context refresh, Boot publishes `ApplicationStartedEvent`, then an `AvailabilityChangeEvent` with `LivenessState.CORRECT`. `ApplicationAvailabilityBean` keeps the latest availability event per state type and exposes the current states through `ApplicationAvailability`. Liveness and readiness are separate values: at this point Boot is live, but readiness is still `REFUSING_TRAFFIC`.
4. Boot invokes `LocalDispatchCatalog.run()` on the startup thread. It validates the configured days and replaces the `volatile` map reference. A Tomcat request thread can see the new catalog as soon as that write occurs. The readiness group still waits for Boot’s own readiness state.
5. After the runners return successfully, Boot publishes `ApplicationReadyEvent`, then an availability change to `ReadinessState.ACCEPTING_TRAFFIC`. The next `/readyz` request can now observe both the accepting state and the installed catalog. If the runner throws instead, startup fails and does not reach this transition.

### From `GET /readyz` to HTTP status

```mermaid
sequenceDiagram
    participant K as Kubelet
    participant T as Tomcat MVC
    participant H as Health web
    participant R as Readiness check
    participant C as Catalog check
    K->>T: GET /readyz
    T->>H: Invoke readiness group
    H->>R: Read lifecycle readiness
    R-->>H: UP
    H->>C: Check catalog snapshot
    C-->>H: UP
    H-->>T: HTTP 200 with status UP
    T-->>K: HTTP 200 with status UP
```

1. **Kubelet** sends `GET /readyz` to the Pod’s application port. **Tomcat MVC** represents the server and Spring Web MVC, which routes the HTTP request.
2. **Tomcat MVC** hands the request to Spring’s `DispatcherServlet`. The additional path mapping selects the readiness group and invokes **Health web**, the `HealthEndpointWebExtension`.
3. **Health web** evaluates the group’s lifecycle contributor, **Readiness check**. `ReadinessStateHealthIndicator` reads `ApplicationAvailability` and returns `UP` for `ACCEPTING_TRAFFIC`. It would return `OUT_OF_SERVICE` for `REFUSING_TRAFFIC`.
4. **Health web** also evaluates **Catalog check**. `DispatchCatalogHealthIndicator.health()` reads the local map and returns `UP` because the installed snapshot is nonempty. An empty snapshot would produce `OUT_OF_SERVICE`. The diagram shows one evaluation order; the checks do not depend on which runs first.
5. **Health web** gives the results to the group’s `StatusAggregator`. It combines them into `UP` in this case; `OUT_OF_SERVICE` would take precedence over `UP`. The group’s `HttpCodeStatusMapper` maps `UP` to `200` and both `DOWN` and `OUT_OF_SERVICE` to `503` under the default mappings. The extension returns the status and response data to **Tomcat MVC**.
6. **Tomcat MVC** writes the response, with the aggregate status in the JSON body and no component details under this configuration. **Kubelet** acts on the HTTP status, not the JSON. A body saying `DOWN` paired with HTTP `200` would not fail a Kubernetes HTTP probe.

In this servlet configuration the checks execute on the thread serving the probe request. There is no scheduled check updating the catalog result in the background. `/livez` takes the same HTTP route to the health machinery but selects the liveness group: `LivenessStateHealthIndicator` reports `UP` for `CORRECT` and `DOWN` for `BROKEN`. It never reads the dispatch catalog.

### See It Yourself

Launch `OrdersApplication` in a debugger. Put a breakpoint on the assignment to `active` in `LocalDispatchCatalog.run()` and configure it to suspend **only the startup thread**. Suspending all threads would stop Tomcat from answering and hide the distinction you are trying to observe.

```bash
curl -sS -i --max-time 3 http://127.0.0.1:8080/livez
curl -sS -i --max-time 3 http://127.0.0.1:8080/readyz
curl -sS -i --max-time 3 http://127.0.0.1:8080/dispatch-days/express
```

While startup is paused, expect `200` from `/livez` and `503` from the other two paths. Resume startup, wait for it to finish, and repeat the requests. Expect both probe paths to return `200` and the dispatch API to return `200` with a body of `1`. Set a second breakpoint in `DispatchCatalogHealthIndicator.health()` to watch a readiness call reach it while a liveness call does not.

**Key points**
- An open Tomcat port, a live application, and an application ready for traffic are distinct states.
- The registry and group configuration are set up at startup; an incoming probe evaluates the selected indicators.
- Actuator maps aggregate health to HTTP status, and Kubernetes bases its decision on that status.

## Run the Probes Under Load

A probe’s **failure threshold** is the number of consecutive failures it takes to act. Its **period** configures how often to check; its **timeout** limits how long the kubelet waits for one check. Tune the three probes separately. Taking an instance out of rotation is less disruptive than killing it, while a fresh container often needs more time than an already running one.

Create `k8s/orders.yml`. The Deployment keeps three Pods running. The Service routes requests to eligible Pods through their named `http` port. The management port is not part of the Service.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: orders
spec:
  replicas: 3
  selector:
    matchLabels:
      app: orders
  template:
    metadata:
      labels:
        app: orders
    spec:
      containers:
        - name: orders
          image: registry.example.com/course/orders:1.0.0
          ports:
            - name: http
              containerPort: 8080
            - name: management
              containerPort: 8081
          startupProbe:
            httpGet:
              path: /readyz # Startup waits for this instance's local catalog.
              port: http
            periodSeconds: 2
            timeoutSeconds: 1
            failureThreshold: 45
          livenessProbe:
            httpGet:
              path: /livez
              port: http
            periodSeconds: 10
            timeoutSeconds: 2
            failureThreshold: 3
          readinessProbe:
            httpGet:
              path: /readyz
              port: http
            periodSeconds: 5
            timeoutSeconds: 2
            failureThreshold: 2
            successThreshold: 1
---
apiVersion: v1
kind: Service
metadata:
  name: orders
spec:
  selector:
    app: orders
  ports:
    - name: http
      port: 8080
      targetPort: http
```

Build the image using this `Dockerfile`. Replace `registry.example.com/course/orders` in both the commands and the manifest with a registry and repository your cluster can pull from.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/orders-1.0.0.jar orders.jar
ENTRYPOINT ["java", "-jar", "orders.jar"]
```

```bash
mvn package
docker build -t registry.example.com/course/orders:1.0.0 .
docker push registry.example.com/course/orders:1.0.0
kubectl apply -f k8s/orders.yml
kubectl rollout status deployment/orders --timeout=3m
```

The kubelet typically sends HTTP probes directly to the Pod IP and container port, not through the Service. **EndpointSlices** are Kubernetes objects that record Service backends and their conditions. When a readiness failure makes a Pod unready, that change has to propagate before ordinary Service routing stops selecting it. It does not cancel requests that were already routed.

```mermaid
flowchart LR
    A["Kubelet"] --> B["Pod port 8080"]
    B -->|"Readiness result"| A
    A --> C["Pod readiness"]
    C --> D["Orders EndpointSlice"]
    D --> E["Service routing"]
    F["Client"] --> E
```

1. **Kubelet** calls **Pod port 8080** directly, so the check does not depend on the Service already routing to that Pod.
2. **Pod port 8080** returns the **Readiness result**. **Kubelet** applies its success and failure thresholds to update **Pod readiness**.
3. **Pod readiness** feeds the controller that updates the **Orders EndpointSlice** with current backend conditions.
4. **Service routing** uses that endpoint information once it propagates. **Client** requests use this routing path, not the direct path used by the probe.

The startup settings give Orders a nominal budget of about 90 seconds of failed checks. That is a starting value, not an exact wall-clock guarantee. Measure cold starts with the same CPU and memory constraints as production, including rollouts where many Pods initialize together. Set the budget to accommodate slow but valid starts without letting a stuck local initialization hold a rollout indefinitely.

A probe can fail without invoking a single health indicator. If all Tomcat request threads are blocked on slow business operations, `/livez` can time out waiting to be served even though the process has not hit a fatal error. An aggressive liveness threshold can turn a load spike into a restart wave. Budget ordinary request and dependency deadlines, keep the liveness check cheap, and test the threshold under saturation. Moving the check to port `8081` changes the failure it detects; it does not fix the saturation.

Keep the checks cheap even when nothing is wrong. At 100 replicas and a five-second readiness period, one remote query per check would add roughly 20 queries per second at the nominal cadence. Readiness checks can run more frequently while a container is unready. Orders does one local map read instead. To investigate an unexpectedly expensive contributor, merge this setting into `application.yml` and compare the warnings with the kubelet’s timeout events:

```yaml
management:
  endpoint:
    health:
      logging:
        slow-indicator-threshold: 200ms
```

That setting logs slow indicators; it does not impose a deadline. It also cannot explain time spent waiting for a request thread before any indicator runs. Check the kubelet events and server saturation separately.

**Key points**
- Set probe thresholds from measured startup and request behavior, not from a single quiet run.
- Readiness changes routing after propagation; it neither cancels requests nor restarts a container.
- Keep probe work bounded and account for the load from every replica.

## What a Health Probe Is NOT

A useful diagnostic is not automatically a safe control signal. Keep the consumers of each signal in mind when you add an indicator or choose a URL.

```mermaid
flowchart LR
    A["Local probe groups"] --> B["Kubelet decisions"]
    C["Dependency health group"] --> D["Operator diagnosis"]
    E["Dispatch request"] --> F["Business handler"]
```

1. **Local probe groups** inform **Kubelet decisions** about restarting a container or making its Pod eligible for traffic.
2. **Dependency health group** informs **Operator diagnosis** about an external system. A failed dependency check does not by itself tell the kubelet what to do.
3. **Dispatch request** reaches the **Business handler**, which still has to check its own preconditions and return the correct result.

### A database restart policy

Suppose Orders later adds a data source and Boot registers a `db` health indicator for it. This is the wrong liveness configuration. A single shared outage can make every Pod report failed liveness at once.

```yaml
management:
  endpoint:
    health:
      group:
        liveness:
          include: "livenessState,db" # Wrong: database loss can restart every Pod.
```

Keep liveness local. If operators need a database diagnostic, give it a separate group on the management port. This configuration fragment assumes `db` exists; do not add it to the standalone dispatch example, which has no such indicator.

```yaml
management:
  endpoint:
    health:
      group:
        liveness:
          include: livenessState
        readiness:
          include: "readinessState,dispatchCatalog"
        dependencies:
          include: db # Diagnose at /actuator/health/dependencies.
```

Whether a dependency belongs in **readiness** is a separate decision. If one Pod alone has lost access to a mandatory dependency and others can still serve, removing that Pod may help. If every Pod shares the same outage and some endpoints still work, failing all readiness checks may turn partial service into no service. Decide what callers should see, including whether they are better served by an explicit `503` from an affected operation than by having no available backend.

### A traffic barrier

Readiness is a routing signal, not authorization and not a guard on every request. Direct calls to a Pod can bypass Service routing. A request already in flight, or another request sent over a connection that was established earlier, might not be governed by the latest readiness decision. That is why `DispatchController` checks the snapshot itself.

The same distinction applies to probe access. Hiding component details changes the response body, not who can reach the endpoint. Omitting port `8081` from the Service does not make it private. Control management access separately, and if you add authentication, test the exact probe URLs. A normal HTTP `200` through `399` can count as probe success; a redirect or login page is not proof that Orders is ready.

### A transaction test

A successful readiness check does not prove that an order can be placed, that every database query succeeds, or even that the caller supplied a supported dispatch option. Misusing probes as full transaction tests adds cost to the request path that controls restarts and routing. Keep the probe focused and run a separate functional check through the same Service URL as real callers.

**Key points**
- Keep shared dependency diagnostics separate from restart decisions.
- Keep request preconditions in the handler even when readiness tests the same condition.
- Check real business behavior separately from the probes that operate the Pod.

## Putting It All Together

After a rollout, start with the observed failure: is the container restarting, running without traffic, or receiving traffic but answering incorrectly? Those symptoms lead to different evidence. An aggregate `/actuator/health` result alone cannot tell you which Kubernetes decision went wrong.

```mermaid
flowchart TD
    A["Orders rollout looks wrong"] --> B["Inspect Pod status and events"]
    B -->|"Probe restarts"| C["Check startup or live path"]
    B -->|"Running but unready"| D["Check ready path and EndpointSlice"]
    B -->|"Ready but requests fail"| E["Check dispatch API through Service"]
```

1. **Orders rollout looks wrong** is the starting symptom. **Inspect Pod status and events** to see restart counts, readiness, and kubelet messages before changing any thresholds.
2. If the events show **Probe restarts**, **Check startup or live path**. Separate connection failures, HTTP `503` responses, and timeouts. Those can point to different problems: a listener that is not open, a check returning failure, or a response not arriving before the deadline.
3. If the container is **Running but unready**, **Check ready path and EndpointSlice**. Compare what the Pod reports with what the Service sees; do not assume the routing update is instantaneous.
4. If Pods are **Ready but requests fail**, **Check dispatch API through Service**. You are now testing the path callers use, not the kubelet’s path to an individual Pod.

Inspect the rollout and its routing state from the workload’s namespace:

```bash
kubectl get pods -l app=orders
kubectl describe pods -l app=orders
kubectl get endpointslices -l kubernetes.io/service-name=orders -o yaml
```

For the functional check, run this from a client in the same namespace that can reach the Service. Expect HTTP `200` with a body of `1`; that verifies the dispatch lookup for `express`, not just the existence of a healthy Pod.

```bash
curl --fail-with-body --max-time 5 http://orders:8080/dispatch-days/express
```

The outcome is deliberately narrower than “everything is healthy.” Orders reports whether it should be restarted and whether it can accept traffic. Operators can diagnose a shared outage without the kubelet reinstalling every catalog, and a caller can test the operation it actually needs.

**Key points**
- Diagnose restart failures, readiness failures, and business failures as separate cases.
- Check kubelet events for probe behavior and EndpointSlices for Service eligibility.
- Verify the business result through the Service, not through the management port.
