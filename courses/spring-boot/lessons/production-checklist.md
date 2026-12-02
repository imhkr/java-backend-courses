# Production Checklist

At 10:00, you release version 42 of `orders-api`, a Spring Boot service that reads customer orders from PostgreSQL. The new process starts, its health check returns `200`, and Kubernetes sends it traffic. By 10:04, customers are seeing errors. The new version cannot read some rows written by the old one.

You roll back by restoring the version 41 application image. Its first request fails too: version 42 removed a column that version 41 still needs. You can restore the executable in seconds, but restoring the database would discard orders accepted since the backup.

For the next release, you keep the old column, test both versions against the expanded schema, and watch the first batch of new replicas before replacing the rest. When errors rise in that batch, you stop the rollout. The old replicas keep serving, and the database still works with both versions.

The difference is not a longer list of settings. Every check now has evidence, an owner, and a decision: what you observe, who acts, and what they do if the check fails.

**A production checklist is a set of evidence-backed release gates that tell you whether to start, continue, stop, or reverse a change.**

## Decide What Must Be True

A release gate is a condition you must satisfy before taking the next release action. “Review the database change” is a task. “Version 41 can still read and write after version 42’s migration, and the release owner has the test result” is a gate. The second statement tells you what failure looks like and why you should stop.

Start with one customer action. For `orders-api`, use `GET /orders/{id}` with a known order and a credential allowed to read it. A synthetic check is an automated request against controlled test data. This one must reach the customer-facing address, authenticate, return the expected status, and produce the expected response body. A `200` with the wrong order is a failure. A success from inside the cluster does not prove that customers can reach the service.

Give each check a time horizon. Artifact, access, and database compatibility checks happen before the rollout. A rollout is the replacement of running replicas with replicas of a new version. During the rollout, check whether new replicas receive real requests and whether those requests behave as expected. After the rollout, check for delayed failures, such as a scheduled job that still assumes the old data format. Three requests in a console do not cover all three horizons.

```mermaid
flowchart TD
    A["Evidence from preflight"] --> B{"Safe to start?"}
    B -->|"No"| C["Do not deploy"]
    B -->|"Yes"| D["Expose first batch"]
    D --> E{"Customer checks pass?"}
    E -->|"No"| F["Stop and assess recovery"]
    E -->|"Yes"| G["Advance rollout"]
    G --> H["Verify after rollout"]
```
1. **Evidence from preflight** records what you checked before deployment, including the image, configuration, and database compatibility.
2. **Safe to start?** is the release owner’s decision. On **No**, choose **Do not deploy** rather than testing a known gap against live traffic.
3. On **Yes**, **Expose first batch** puts a limited number of new replicas into service while old ones remain available.
4. **Customer checks pass?** compares the new batch with the agreed criteria. On **No**, **Stop and assess recovery** prevents further exposure while you determine whether reverting is safe.
5. On **Yes**, **Advance rollout** replaces more replicas. Once replacement is complete, **Verify after rollout** checks that things still work without the old replicas taking traffic.

Make the evidence specific to the release. An image digest identifies image contents; a tag is a name that a registry can point at different contents over time. Record the full digest you tested and deploy that same digest. Record the configuration revision separately: a correct image can still connect to the wrong database. Record the database migration revision and the prior working image digest so the on-call engineer does not have to guess what “the previous version” means.

Define the acceptance criteria before exposure. For example, a team might require at least 500 requests to the new version, no failed synthetic order lookups, and a 5xx rate no more than 0.5 percentage points above the old version over the same observation window. These numbers are examples, not defaults. A 5xx is a server-error response; it does not capture wrong results hidden inside successful responses. At low traffic, 500 requests may take hours, and a few successes are not enough evidence to make the threshold meaningful. Use additional controlled traffic or hold the rollout rather than calling missing evidence a pass.

**Key points**
- A gate needs observable evidence, an owner, and a stop condition.
- Test the same image digest you deploy and track configuration separately.
- A working customer request proves more than a green infrastructure check.

## Put Release Controls in Configuration

A probe is a periodic check Kubernetes sends to a container. A startup probe gives a slow process time to start before liveness and readiness checks take over. A liveness probe asks whether Kubernetes should restart the container. A readiness probe asks whether the replica should receive new Service traffic. A Service is the Kubernetes object that provides a stable destination for a changing set of replicas. Keep those three questions separate: an unavailable shared database is not a reason to restart every orders process.

Start with Spring Boot’s Spring MVC and Actuator starters, `spring-boot-starter-webmvc` and `spring-boot-starter-actuator`. In this example, the application and its health endpoints use the same HTTP port. Health groups are named subsets of the checks that contribute to Actuator health. We expose the `health` endpoint and turn on Boot’s liveness and readiness groups explicitly so the behavior is not tied to environment detection.

```yaml
# application.yml
spring:
  application:
    name: orders-api
  lifecycle:
    timeout-per-shutdown-phase: 20s

server:
  shutdown: graceful
  tomcat:
    threads:
      max: 100

management:
  endpoints:
    web:
      exposure:
        include: health
  endpoint:
    health:
      probes:
        enabled: true
      show-details: never
```

Graceful shutdown gives in-flight requests time to finish after shutdown begins. The `20s` setting is a timeout for each lifecycle shutdown phase, not a guarantee that the whole process exits in 20 seconds. The Tomcat thread setting is an example limit for request workers with normal platform-thread execution, not a throughput target. Measure the service with the CPU and memory limits it actually runs with before accepting either value.

Here is the probe and rollout configuration in `deployment.yml`. Replace the sample registry reference with the approved image digest before applying it. The separate Service selects pods with `app: orders-api` and routes to their `http` port. The deployment assumes three replicas and capacity for a fourth while updating.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: orders-api
spec:
  replicas: 3
  minReadySeconds: 15
  progressDeadlineSeconds: 600
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  selector:
    matchLabels:
      app: orders-api
  template:
    metadata:
      labels:
        app: orders-api
    spec:
      terminationGracePeriodSeconds: 40
      containers:
        - name: orders-api
          image: registry.example.com/commerce/orders-api:42
          ports:
            - name: http
              containerPort: 8080
          startupProbe:
            httpGet:
              path: /actuator/health/liveness
              port: http
            periodSeconds: 2
            failureThreshold: 60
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
            periodSeconds: 3
            timeoutSeconds: 2
            failureThreshold: 2
          resources:
            requests:
              cpu: "500m"
              memory: "512Mi"
            limits:
              cpu: "1"
              memory: "1Gi"
```

The startup probe allows roughly two minutes of consecutive failures at the configured interval. A failed startup or liveness probe can lead to a container restart after its threshold. A failed readiness probe does not restart the container. It changes whether that replica is eligible for normal Service routing, once the result has propagated. Readiness can therefore protect customers from a replica that cannot yet serve them without throwing away the process.

```mermaid
flowchart TD
    A["Container starts"] --> B{"Startup probe passes?"}
    B -->|"Not yet"| C["Retry or restart at threshold"]
    B -->|"Yes"| D["Enable liveness and readiness"]
    D --> E{"Readiness passes?"}
    E -->|"No"| F["Keep out of Service traffic"]
    E -->|"Yes"| G["Eligible for Service traffic"]
    D --> H{"Liveness keeps failing?"}
    H -->|"Yes at threshold"| I["Restart container"]
    H -->|"No"| J["Keep container running"]
```
1. **Container starts** begins the probe lifecycle, and **Startup probe passes?** tests the liveness endpoint while startup is in progress.
2. On **Not yet**, **Retry or restart at threshold** allows transient startup failures but eventually gives Kubernetes a reason to replace a stuck container.
3. On **Yes**, **Enable liveness and readiness** starts two independent decisions.
4. **Readiness passes?** controls routing. On **No**, **Keep out of Service traffic** prevents normal routing to that replica; on **Yes**, **Eligible for Service traffic** lets the routing system include it.
5. **Liveness keeps failing?** controls restarts. On **Yes at threshold**, **Restart container** gives a stuck process a new start; on **No**, **Keep container running** avoids disrupting a process that still passes its liveness check.

If you configure a custom Spring Security `SecurityFilterChain`, verify the probe paths are reachable without credentials from the probe caller, while customer API paths still require the intended authentication and authorization. Do not solve a probe’s `401` by allowing anonymous access to every Actuator endpoint. Keep management routes off the public ingress, the routing layer exposed to customers. `show-details: never` limits the body of health responses; it does not enforce network access.

**Key points**
- Startup protects slow initialization, liveness controls restarts, and readiness controls routing.
- Probe the application port when you need to know whether it can accept HTTP requests.
- Set resource and shutdown budgets using measurements, not copied defaults.

## Under the Hood

Consider what happens after you apply that Deployment. The Deployment controller coordinates ReplicaSets, which maintain the desired number of matching pods. A pod holds the application container. Once the pod is assigned to a node, the `kubelet`, the Kubernetes agent on that node, starts the container through the container runtime. The JVM starts `main`, and `SpringApplication.run` creates the application context, Spring’s registry and lifecycle manager for application objects.

For the servlet application in this example, Boot uses `AnnotationConfigServletWebServerApplicationContext`. It inherits from `GenericApplicationContext`, which already has a `DefaultListableBeanFactory` when context refresh begins. The bean factory stores definitions of the objects Spring will create and manages their instances. Boot prepares configuration in the environment before the refresh uses it; the server settings and management endpoint settings are bound as the corresponding infrastructure is built.

During context refresh, `ServletWebServerApplicationContext.onRefresh()` creates the embedded web server. Boot’s `TomcatWebServer` initializes Tomcat but removes its connectors during that initialization step. A connector is the component that listens for incoming HTTP connections. Creating Tomcat is therefore not the same as opening port `8080`. Next, Spring finishes creating and initializing the remaining non-lazy singletons, the objects shared within that context. In `finishRefresh()`, the lifecycle processor starts `WebServerStartStopLifecycle`, which starts the web server and opens the application port.

```mermaid
sequenceDiagram
    participant K as Kubelet
    participant B as Boot
    participant T as Tomcat
    participant A as Actuator
    participant API as Kubernetes API
    participant E as EndpointSlice controller
    participant R as Service routing
    K->>B: Start application through container runtime
    B->>T: Initialize server without leaving connectors listening
    B->>B: Finish non-lazy singleton initialization
    B->>T: Start server and open application port
    B->>B: Publish ApplicationStartedEvent, then liveness CORRECT
    opt Startup probe succeeds while runners are still running
        K->>T: GET /actuator/health/liveness
        T->>A: Evaluate liveness health group through MVC
        A-->>T: UP, mapped to HTTP 200
        T-->>K: Return successful startup probe response
    end
    B->>B: Complete application runners
    B->>B: Publish ApplicationReadyEvent, then readiness ACCEPTING_TRAFFIC
    Note over K,T: Readiness probes run only after the startup probe succeeds
    K->>T: GET /actuator/health/readiness
    T->>A: Evaluate readiness health group through MVC
    A-->>T: UP, mapped to HTTP 200
    T-->>K: Return successful readiness probe response
    K->>API: Report Pod ready after probe thresholds are met
    API-->>E: Deliver Pod status update
    E->>API: Update the Service's EndpointSlices
    API-->>R: Deliver EndpointSlice update
    R->>R: Update eligible Service destinations
```
1. **Kubelet** starts the application container through the container runtime. The JVM runs `main`, which calls `SpringApplication.run`.
2. **Boot** initializes **Tomcat** without leaving its connectors listening.
3. **Boot** finishes non-lazy singleton initialization, then starts **Tomcat** through the lifecycle processor and opens the application port.
4. After refresh, **Boot** publishes `ApplicationStartedEvent` and then liveness `CORRECT`. The startup probe can now pass even if the application runners are still running. It can also first succeed after the runners finish.
5. Once the runners return, **Boot** publishes `ApplicationReadyEvent` and then an availability change to `ACCEPTING_TRAFFIC`. `ApplicationAvailabilityBean` records that change; **Actuator** reads the state rather than setting it.
6. After the startup probe succeeds, **Kubelet** can probe readiness. **Tomcat** handles the HTTP request through MVC, **Actuator** evaluates the readiness group and maps its status to an HTTP code, and **Kubelet** applies the probe thresholds. The diagram shows a successful readiness check after Boot accepts traffic.
7. **Kubelet** reports Pod readiness to the **Kubernetes API**. The **EndpointSlice controller** observes the Pod update and updates the Service's EndpointSlices. **Service routing** components consume those updates and adjust eligible destinations.

The sequence shows a successful readiness check, not the first possible check. A server with an open port can still be unready. After context refresh, Boot publishes its started event and updates liveness to `CORRECT`. It invokes any `ApplicationRunner` and `CommandLineRunner` beans before publishing its ready event and changing readiness to `ACCEPTING_TRAFFIC`. Work that a runner starts on another thread and then abandons is not included in that wait. If a task is required for correct responses, finish it before the runner returns or represent the unfinished state explicitly in readiness.

At runtime, Boot’s `ApplicationAvailability` exposes liveness and readiness states. Its `ApplicationAvailabilityBean` listens for availability changes and keeps the latest event by state type. That state is local to the application context; it is not stored in Kubernetes or PostgreSQL. The `ReadinessStateHealthIndicator` reads readiness through `ApplicationAvailability`. Actuator’s `HealthEndpointWebExtension` resolves the requested health group and its contributors and applies the HTTP status mapping. With the default mapping, a readiness result of `OUT_OF_SERVICE` produces `503`; `UP` produces `200`.

Startup runs on the thread invoking `SpringApplication.run`. Health probes arrive later as ordinary HTTP work, handled by Tomcat request threads in the configuration shown here. That difference matters under load. A timeout on a liveness probe can mean that request workers are saturated, not that the JVM is deadlocked. If every replica is saturated and restarts at the same time, restarts can turn a slow service into an unavailable one. Measure probe latency under load and keep probe handlers fast.

The control plane acts on reported state rather than checking each request against the application. For a selector-based Service, the EndpointSlice controller updates EndpointSlices, API objects containing endpoint addresses and conditions. Routing components observe those objects and update where they send traffic. This propagation takes time. A ready response does not make traffic arrive immediately, and changing readiness does not recall requests or connections already in flight. External load balancers can have their own update timing as well.

### See It Yourself

In a staging namespace, watch the pod, the Service’s EndpointSlices, and the application logs in separate terminals. These commands assume the `orders-api` Deployment and Service already exist in namespace `commerce`.

```bash
kubectl -n commerce get pods -l app=orders-api -w
kubectl -n commerce get endpointslices \
  -l kubernetes.io/service-name=orders-api -o yaml -w
kubectl -n commerce logs -f deployment/orders-api --timestamps
```

To observe one replica without Service routing, choose its pod name from the first command and forward the application port. Run the two `curl` commands in a separate terminal.

```bash
kubectl -n commerce port-forward pod/"${POD_NAME}" 18080:8080
curl -i http://127.0.0.1:18080/actuator/health/liveness
curl -i http://127.0.0.1:18080/actuator/health/readiness
```

To make the startup distinction visible, temporarily put a breakpoint in an existing `ApplicationRunner` in a local debug run. Suspend only the startup thread so Tomcat can answer probes. While the runner is paused, compare the two endpoints: liveness can return `200` while readiness returns `503`. Release the breakpoint and observe readiness change. Remove the breakpoint before using the run to judge real startup time.

**Key points**
- Tomcat construction, port opening, and readiness are separate events.
- Readiness is application state observed by a probe, then propagated through Kubernetes.
- A fast health check can still time out when its request workers are starved.

## Budget for Failure Before You Roll Out

Suppose `orders-api` uses a connection pool, a reusable set of physical PostgreSQL connections. With three replicas and a maximum of 16 connections per replica, the application can use up to 48. During an ordinary rollout with one extra replica, budget for at least 64. That is not necessarily the worst case: terminating pods can still hold connections while replacements start, and an autoscaler can raise the replica count. Add migration jobs, other applications, and room for operators. Check both the configured PostgreSQL limit and the workload the database can sustain; being below the connection limit does not make a slow query fast.

A resource budget also covers time. When all connections are busy, requests wait for one. While they wait, they occupy application capacity. If a caller gives up and retries, the new request can arrive while the first is still doing work. Bound the time spent acquiring a connection and executing work, and make sure the customer’s request deadline leaves room for the application to return a useful error. For a customer operation with side effects, a timeout does not tell you whether the operation took effect. Do not retry it blindly.

```mermaid
flowchart TD
    A["Old and new replicas overlap"] --> B["Potential connection demand rises"]
    B --> C{"Database capacity gate passes?"}
    C -->|"Yes"| D["Continue customer checks"]
    C -->|"No"| E["Stop advancing rollout"]
    E --> F["Identify the bottleneck and reduce load or restore capacity"]
```
1. **Old and new replicas overlap**, raising potential connection demand because more pools can hold connections.
2. **Database capacity gate passes?** checks connection headroom and whether the database can sustain the workload. On **Yes**, **Continue customer checks** because headroom alone does not prove requests are correct.
3. On **No**, **Stop advancing rollout** without waiting for customer errors. Check for pool acquisition waits, PostgreSQL rejecting new connections, and slow queries. These are different symptoms and need different fixes.
4. **Identify the bottleneck and reduce load or restore capacity** before reassessing the gate.

Treat a schema migration, a versioned change to the database structure, as part of that same release budget. Suppose you replace `shipping_postcode` with `delivery_postcode`. The wrong way is a direct rename while old replicas still run:

```sql
ALTER TABLE orders
    RENAME COLUMN shipping_postcode TO delivery_postcode; -- Old SQL breaks.
```

Use expand and contract instead: add the new shape while preserving the old one, move callers and data to the new shape, then remove the old shape in a later release. Start with a migration that has a short wait budget for its schema lock. The following PostgreSQL script runs as a standalone transaction; if a migration tool already manages the transaction, let it own those boundaries.

```sql
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE orders ADD COLUMN delivery_postcode text; -- Old column stays.
COMMIT;
```

Even an additive change can fail. PostgreSQL needs an `ACCESS EXCLUSIVE` table lock for this `ALTER TABLE`, which conflicts even with plain reads. If a long transaction holds a conflicting lock, the migration can wait and other work can queue behind it. A short `lock_timeout` bounds the wait for the lock; it does not bound how long the operation runs after it acquires the lock. Treat a lock timeout as a failed release gate. Find the blocking work before retrying, rather than retrying continuously and recreating the queue.

For the first compatible application release, keep the old column authoritative for reads. New writers update both columns in the same database transaction, but old writers still update only the old column. That makes “prefer the new value if it exists” unsafe during overlap: an old writer can leave a newer value in `shipping_postcode` and a stale value in `delivery_postcode`. Once every writer updates both, reconcile historical rows in bounded batches and verify parity. Switch reads in a subsequent release, keep both columns current throughout the rollback window, and remove the old column only when no running or permitted rollback version needs it.

Rehearse two recoveries separately. Application rollback restores an earlier executable and depends on compatible data and configuration. Database recovery restores data to a chosen recovery point and may lose accepted writes. Verify restore time and data loss on an isolated copy, rather than inferring them from the presence of a backup. On release day, the on-call engineer needs to know which recovery preserves customer orders.

**Key points**
- Budget database connections for overlap, termination, and other clients.
- Keep one source of truth until all writers follow the new contract.
- A lock timeout limits waiting, not the duration of a migration.
- Rehearse application rollback and database recovery separately.

## What a Production Checklist Is NOT

### A Dashboard With Every Tile Green

Aggregate metrics combine observations across replicas. If old replicas serve most requests, their successes can hide failures in the new batch. Compare a bounded release label, such as the image version recorded by your telemetry pipeline, across error rate, request latency, and request volume. Include the synthetic response check. An average across all replicas is useful for assessing customer impact; it is not enough to decide whether to advance a rollout.

### A Reason to Auto-Restart on Every Error

The wrong way to check a shared PostgreSQL dependency is to put it in liveness. During a database outage, replacement containers would also fail the check and needlessly spend CPU and connections starting again.

```yaml
management:
  endpoint:
    health:
      probes:
        enabled: true
      group:
        liveness:
          include: livenessState,db # Wrong: a database outage can trigger startup or liveness restarts.
```

The `db` contributor in that example assumes a configured `DataSource` and its database health indicator. Keep the restart decision local. The following configuration is the explicit form of the local groups used in this lesson. Investigate a database outage using database telemetry and customer request checks rather than using it as a restart trigger.

```yaml
management:
  endpoint:
    health:
      probes:
        enabled: true
      group:
        liveness:
          include: livenessState # Restart only on the local liveness decision.
        readiness:
          include: readinessState
```

Consider a dependency in readiness only if the routing consequence is useful. If all replicas share one database, marking every replica unready can remove every Service destination at once, including any routes that could still respond without the database. A failed dependency that affects only one replica is a different case: removing just that replica can protect the rest. Make the choice per service, rather than making every health group a copy of the global health endpoint.

### A Promise That Rollback Is Always Safe

A pod revision contains an application template, not a snapshot of PostgreSQL, external secrets, or requests already processed. Kubernetes can replace pods from a prior template, but it does not reverse durable writes. If old code misreads rows created by the new version, stop further exposure and choose a forward repair: deploy a compatible fix or repair the affected data before resuming. If the reversal is safe, watch the rollback as carefully as the forward release.

```mermaid
flowchart TD
    A["Release signal fails"] --> B["Stop expanding exposure"]
    B --> C["Compare versions and investigate shared dependencies"]
    C --> D{"Is rollback safe and likely to help?"}
    D -->|"Yes"| E["Restore known-good version and verify"]
    D -->|"No or unknown"| F["Keep the hold and choose a repair for the diagnosed failure"]
```
1. **Release signal fails** means an agreed check did not pass. **Stop expanding exposure** before investigating.
2. **Compare versions and investigate shared dependencies** to distinguish a candidate regression from a service-wide problem.
3. Restore the prior version only if it can use the current data and intended rollback configuration and reverting is likely to help. Verify customer behavior after restoring it. Otherwise, keep the hold and address the diagnosed failure without an unsafe or ineffective rollback.

**Key points**
- Compare versions separately and validate customer-visible results.
- Shared dependency outages should not restart every replica.
- Reverting pods does not undo durable writes or external configuration.

## Putting It All Together

Assign one release owner to make the go or stop decision and one on-call owner to handle recovery if the release fails. Record the exact image digest, the configuration revision, the migration revision, and evidence that the prior application works with the updated schema. Review the access boundary: the deployment credential can change the intended workload, the application credential has only the database permissions it needs, and the customer-facing address does not expose management routes. Never record secret values in the release notes.

Start by verifying the release manifest before you apply it. A server-side dry run sends the change to the Kubernetes API for validation and admission without persisting it. This catches rejected configuration, not insufficient database capacity or incorrect order responses.

```bash
kubectl -n commerce apply --dry-run=server -f deployment.yml
kubectl -n commerce diff -f deployment.yml
```

`kubectl diff` returns exit status `1` when it finds changes. Read the diff and confirm that the image and intended configuration are the only changes you expect. Do not confuse an expected diff with a failed validation.

A rolling update with `maxSurge: 1` replaces replicas in small steps, but Kubernetes does not wait for your customer metrics between steps. `minReadySeconds` counts how long a replica stays ready before the Deployment counts it as available. It is not a customer acceptance window, and a failed progress deadline reports a stalled rollout rather than rolling it back. If you need a hard hold for the first batch, use separate stable and first-batch Deployments and explicitly route a controlled share to the first batch, or use a rollout controller that enforces the hold. Do not rely on a human pausing a fast rollout at exactly the right time.

```mermaid
flowchart TD
    A["Approve release evidence"] --> B["Route to first batch"]
    B --> C["Check known order and metrics"]
    C --> D{"All gates pass?"}
    D -->|"No"| E["Hold and recover"]
    D -->|"Yes"| F["Promote exact image"]
    F --> G["Verify full rollout"]
    G --> H["Close release with evidence"]
```
1. **Approve release evidence** confirms that configuration, compatibility, and recovery checks are complete before exposure.
2. **Route to first batch** gives the approved image a limited amount of traffic while the stable version remains available.
3. **Check known order and metrics** validates the response body and measures how the new version behaves under traffic.
4. **All gates pass?** is the promotion decision. On **No**, **Hold and recover** keeps the exposure from growing and selects a recovery based on current data.
5. On **Yes**, **Promote exact image** uses the same digest in the stable Deployment. **Verify full rollout** checks that the promoted replicas can handle the full workload.
6. **Close release with evidence** records the final result, the rollback boundary, and who owns any follow-up schema cleanup.

The following commands promote the reviewed manifest after the first-batch gate passes and watch the stable Deployment. The public synthetic request runs with an approved short-lived token against a controlled order. Set the expected values from the test fixture rather than taking them from the response you just received.

```bash
kubectl -n commerce apply -f deployment.yml
kubectl -n commerce rollout status deployment/orders-api --timeout=10m

curl --fail-with-body --silent --show-error --max-time 5 \
  --header "Authorization: Bearer ${SMOKE_TOKEN}" \
  "${ORDERS_BASE_URL}/orders/${SMOKE_ORDER_ID}" |
  jq -e --arg id "${SMOKE_ORDER_ID}" --arg status "${SMOKE_ORDER_STATUS}" \
    '.id == $id and .status == $status'
```

Run the shell with `pipefail` enabled so a failed `curl` cannot be hidden by a successful body check. For an API whose contract requires exactly `200`, capture and assert that response code in the release runner as well; `--fail-with-body` alone does not assert an exact success status. Use the same public check before and after promotion, and use the version-specific telemetry to confirm which replicas handled the first-batch traffic.

Finally, verify that the release is safe to leave unattended. Look for errors that only occur after the old replicas disappear. Confirm that termination drains requests within the measured grace period and that clients do not see a burst of errors when replicas are removed. Keep the old column and the tested recovery path until the agreed rollback window closes. A release is done when you can explain what changed, show that customers can use it, and hand off a recovery path that still works.

**Key points**
- Give first-batch checks a real hold before promotion.
- Treat Kubernetes rollout status and customer acceptance as different checks.
- Close the release with evidence and an explicit rollback boundary.
