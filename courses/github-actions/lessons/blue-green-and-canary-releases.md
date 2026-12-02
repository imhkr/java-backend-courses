# Blue-Green and Canary Releases

At 10:00, you deploy a new version of a Java order API. Its health check passes. At 10:02, customers start getting `500` responses when they look up orders placed with a discount. The health check never reads an order, so it keeps passing.

Your team redeploys the old image. That takes several minutes: Kubernetes must start the old containers, wait for them to become ready, and remove the new containers. The fix is simple, but getting it back into service takes longer than deciding to use it.

Next time, you keep the old version running in a pool called **blue** and start the new version in a separate pool called **green**. You send a test request directly to green. When it passes, you change where production requests go. If the error returns, you can route new requests back to blue without starting another container.

A direct test still cannot tell you how green behaves across your real mix of orders. So before sending everyone to green, you send it a small share of production traffic and compare its results with blue. That small trial is the **canary**. If you can't collect enough useful evidence, you leave the release undecided rather than treating silence as success.

**Blue-green and canary releases control exposure to a new version: blue-green keeps two versions available for a traffic switch, while a canary sends a limited share of real traffic to the new version before promotion.**

## Separate Deployment from Exposure

Deployment puts code into a runnable environment. Exposure determines which production requests that code receives. A Kubernetes Deployment manages replicas of a workload; a Pod is the unit that runs its containers. A Service gives a group of Pods a stable network address and selects them by label. A Gateway accepts traffic, and an HTTPRoute tells the Gateway which Services should receive matching requests.

Use two Deployments and two Services for the order API. Each Service selects exactly one pool. The public route starts at `100:0`, meaning blue receives all traffic selected by that route and green receives none. Green still has a Service, so an authorized client inside the cluster can test it before changing the public route.

```mermaid
flowchart LR
    Client["Production client"] --> Listener["Gateway listener"]
    Route["HTTPRoute configuration"] -.->|"Configures routing"| Listener
    Listener -->|"Selected backend: weight 100"| Blue["Blue Service"]
    Listener -.->|"Configured only: weight 0"| Green["Green Service"]
    Blue -->|"Selects"| BluePods["Blue Pods"]
    Green -->|"Selects"| GreenPods["Green Pods"]
    Probe["In-cluster probe"] --> Green
```

1. The **Production client** sends an order lookup to the **Gateway listener**. The data plane matches the API hostname using the configured **HTTPRoute**.
2. With blue at weight `100` and green at `0`, the data plane selects the **Blue Service** backend for matching production traffic. The Gateway implementation may forward to blue endpoints directly rather than through the Service address.
3. Weight `0` leaves the **Green Service** configured but unselected for new requests matching this rule. The dashed arrow does not represent forwarded requests.
4. The **Blue Service** selects the **Blue Pods**, which run the version customers already use.
5. The **Green Service** selects the **Green Pods**, which run the candidate and can be tested independently.
6. The **In-cluster probe** reaches the **Green Service** directly. This proves a path through green, not the public route, its TLS configuration, or its production authentication policies.

For a blue-green cutover, move directly from `100:0` to `0:100` after validation. For a canary using the same setup, move through stages such as `95:5`, `75:25`, and `0:100`. These are relative weights, not promises that exactly five of the next hundred requests will hit green. Choose the stages based on how quickly you can collect useful evidence and how much exposure you can tolerate if the candidate is broken.

Blue and green are names, not permanent roles. After green becomes the stable pool and its rollback window closes, blue can host the next candidate. Record the stable pool and its image digest explicitly. A workflow that always treats blue as stable can overwrite the version currently serving customers.

Keeping both pools ready costs capacity. For a switch to `0:100`, green needs enough capacity to take all traffic, and blue needs enough capacity to take it back. If you cannot afford two warm pools or cannot safely run both application versions against the same data, don't promise a fast switchback. An ordinary rolling update may be more appropriate if the change is low risk and the time required to redeploy is acceptable.

**Key points**
- Deployment installs code; routing exposes it to customers.
- A zero-weight pool can be tested through its own Service.
- Blue and green identify pools, not which version is stable.
- A fast switchback requires the previous pool to stay warm.

## Build Two Pools and One Route

The example uses a Spring MVC order API. Its `/orders/demo` endpoint represents a known order that a release probe can look up. The response contains a revision so the probe can tell whether it reached the candidate. This is a fixture, not an order persistence design. In a real service, use a protected test account and exercise the same read path customers use.

With `spring-boot-starter-webmvc` on the classpath, the application needs only this Java entry point. The release job sets `RELEASE_REVISION` from its revision input. Supply that revision and the image digest from the same trusted build record; the job does not verify their association.

```java
package com.example.orders;

import java.util.Map;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class OrderApplication {

    private final String revision;

    public OrderApplication(@Value("${release.revision:dev}") String revision) {
        this.revision = revision;
    }

    public static void main(String[] args) {
        SpringApplication.run(OrderApplication.class, args);
    }

    @GetMapping("/orders/demo")
    public Map<String, String> demoOrder() {
        return Map.of(
                "orderId", "demo",
                "status", "CONFIRMED",
                "revision", revision);
    }
}
```

Use a dedicated readiness endpoint so Kubernetes can decide whether a Pod should receive Service traffic. Add `spring-boot-starter-actuator` for the endpoints configured in `src/main/resources/application.yml`. Readiness says a Pod is prepared to accept traffic; it does not establish that a release produces correct order responses. That is why the example also checks `/orders/demo`.

```yaml
spring:
  application:
    name: orders
release:
  revision: ${RELEASE_REVISION:dev}
management:
  endpoint:
    health:
      probes:
        enabled: true
```

The routing example assumes an existing Gateway named `public` in namespace `orders`, a listener for `orders.example.com`, and a Gateway API implementation that supports weighted HTTP backends. Installing the Gateway API resource definitions alone does not install anything that will forward a request. The cluster must also have a controller that turns the route into configuration for a proxy or load balancer.

The following `deploy/route.yml` is **bootstrap configuration**. Apply it when blue is ready and before exposing the API. Once the release job owns the live weights, don't reapply the bootstrap file on every release: its `100:0` values would send traffic back to blue.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: orders
  namespace: orders
spec:
  parentRefs:
    - name: public
  hostnames:
    - orders.example.com
  rules:
    - backendRefs:
        - name: orders-blue
          port: 80
          weight: 100
        - name: orders-green
          port: 80
          weight: 0
```

Use an image digest, a content identifier for the published image, rather than a mutable tag. Render the same pool template once per pool. `POOL` is `blue` or `green`; `IMAGE` is a full `repository@sha256:…` reference; `REVISION` is the built commit. The namespace must already exist.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: orders-${POOL}
  namespace: orders
spec:
  replicas: 3
  progressDeadlineSeconds: 300
  selector:
    matchLabels:
      app: orders
      pool: ${POOL}
  template:
    metadata:
      labels:
        app: orders
        pool: ${POOL}
    spec:
      containers:
        - name: orders
          image: "${IMAGE}"
          env:
            - name: RELEASE_REVISION
              value: "${REVISION}"
          ports:
            - name: http
              containerPort: 8080
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: http
            periodSeconds: 5
---
apiVersion: v1
kind: Service
metadata:
  name: orders-${POOL}
  namespace: orders
spec:
  selector:
    app: orders
    pool: ${POOL}
  ports:
    - name: http
      port: 80
      targetPort: http
```

```bash
envsubst '${POOL} ${IMAGE} ${REVISION}' < deploy/pool.yml |
  kubectl apply -f -
kubectl -n orders rollout status "deployment/orders-${POOL}" --timeout=5m
```

```mermaid
flowchart LR
    Digest["Published image digest"] --> Deploy["Green Deployment"]
    Deploy --> Pods["Green Pods"]
    Pods -->|"Readiness passes"| Slice["Ready Service endpoints"]
    Service["Green Service"] --> Slice
```

1. The **Published image digest** identifies the image in the **Green Deployment**, so starting another replica does not pick up a newly moved tag.
2. The **Green Deployment** controls the replica count and Pod template for the **Green Pods**.
3. When readiness passes, the **Green Pods** can be marked as **Ready Service endpoints**; readiness is an input to endpoint selection, not an order-lookup test.
4. The **Green Service** selects Pods with both `app: orders` and `pool: green`. Kubernetes represents the Service's endpoints in EndpointSlice objects.

A tempting shortcut is to change green's replica count and call that a canary. First consider this Service. It matches **both** pools because it has no `pool` selector.

```yaml
apiVersion: v1
kind: Service
metadata:
  name: orders-mixed
  namespace: orders
spec:
  selector:
    app: orders # Wrong: selects both blue and green.
  ports:
    - port: 80
      targetPort: http
```

With this shortcut, replica counts, endpoint readiness, and connection reuse can all change how much traffic the candidate receives. A request to the mixed Service is not a reliable green-only probe, although you can keep a separate green Service for testing. As long as the public route uses only the mixed backend, it cannot set green’s weight to zero independently of blue. Use the per-pool selectors and explicit backend weights instead. Then you can scale a pool without making scaling itself a release decision.

**Key points**
- Pin the built image by digest and keep the two Service selectors disjoint.
- Wait for rollout readiness, then test an application path separately.
- Put traffic weights in the route, not in the ratio of Pod counts.
- Give one process ownership of live weights; keep bootstrap manifests out of routine deployment.

## Under the Hood

When the release job sets the route to `95:5`, it does not send a command directly to the Gateway. It writes a desired state to the Kubernetes API. A controller observes that state and updates the components that handle requests. The part that configures traffic is the **control plane**. The part that actually forwards traffic is the **data plane**.

```mermaid
sequenceDiagram
    participant Job as Job
    participant API as API
    participant Ctrl as Controller
    participant Proxy as Proxy
    participant App as Green
    Job->>API: Patch route weights
    Note over API: Store updated route
    par Patch response
        API-->>Job: Return updated route
    and Watch and reconciliation
        API-->>Ctrl: Notify controller of route change
        Ctrl->>Proxy: Reconcile backend weights
        Note over Proxy: Matching request arrives after this proxy applies the update
        Proxy->>App: Forward selected request
        App-->>Proxy: Return order response
    end
```

1. **Job** sends the new weights to **API** in one patch. This keeps the two weights together as a single change to the route object.
2. **API** returns the updated route after accepting the write. The response confirms the API update, not the proxy update.
3. **Controller** can learn of the change through a Kubernetes API watch. The watch notification and the job’s receipt of the patch response have no guaranteed order.
4. **Controller** reconciles the desired route into a data-plane configuration for **Proxy**. Reconciliation means repeatedly working to make the observed state match the desired state. The controller-to-proxy arrow represents that effect; the delivery mechanism depends on the implementation.
5. A matching request arrives at **Proxy** after it has a configuration. The route supplies the eligible backends and their relative weights.
6. For a request assigned to green, **Proxy** forwards it to **Green**, an application instance reached through the green backend.
7. **Green** returns the order response to **Proxy**, which can then return it to the client. **Job** and **API** do not participate in serving this request.

When you deploy the candidate, the Deployment controller creates or updates a ReplicaSet, the object that maintains the requested number of Pods for a version of the template. A scheduler assigns new Pods to nodes. The kubelet on each assigned node ensures its containers run and performs the configured readiness check. Spring Boot creates the `OrderApplication` instance and injects its revision at startup; each lookup uses that existing instance to create a response. A rollout check observes Kubernetes state. It does not invoke your business endpoint or wait for the public route to send it traffic.

The EndpointSlice controller tracks which Pods match each Service and represents them as endpoint entries with conditions such as readiness. The route, meanwhile, has one rule with a `backendRefs` list of two weighted Service references. The Gateway implementation may program the proxy with endpoints directly or forward through a Service address. Do not assume that every Gateway uses Kubernetes Service forwarding for every request, or that its balancing algorithm uses a particular random-number generator.

At request time, a proxy worker handles the connection and matches the hostname and route rule. There is no Kubernetes API lookup for each request. On the application side in this Spring MVC example, an embedded Tomcat request thread calls through Spring MVC to `demoOrder`; the workflow runner is a separate process and never runs that method. Controller reconciliation can have its own workers, and proxy instances can receive configuration at different times. The important boundary isn't their exact thread count. It's that an API write, proxy configuration, and request execution are separate events.

This is why “route patched” is not the same as “observation window started.” Look at the route's parent status for `Accepted` and `ResolvedRefs` conditions from the intended controller. When checking freshness, compare their `observedGeneration` with the route's `metadata.generation`. These checks can show that the controller has processed the relevant configuration and resolved its references. They do not prove that every proxy is using it. Confirm exposure separately with request counts from the production path, broken down by selected backend.

### See It Yourself

Run these commands from a machine with cluster access. Compare the stored weights, the controller's route status, and the endpoints for each pool. The first command watches API state; it does not watch requests.

```bash
kubectl -n orders get httproute orders -w -o yaml
kubectl -n orders describe httproute orders
kubectl -n orders get endpointslices \
  -l kubernetes.io/service-name=orders-green -o yaml
```

Then make an authorized request through the public hostname and compare it with your Gateway's backend telemetry. The demo response reports the configured revision. Use it to check for the expected release label, not to verify the responding container’s image digest. One response proves that a path worked once, not that the expected traffic proportion has arrived. At `0:100`, continued blue requests after the expected propagation and drain period deserve investigation before you touch blue.

```bash
curl --fail --silent --show-error \
  --max-time 5 https://orders.example.com/orders/demo
```

**Key points**
- The API stores desired weights; the controller configures the data plane.
- Readiness changes endpoint eligibility, not the release's configured weights.
- A fresh route status is useful evidence, but proxy observations confirm exposure.
- Request handling stays on the proxy and application path, off the deployment runner.

## Gate on Evidence, Not Elapsed Time

A release gate is a decision based on observed behavior. Start by counting requests handled by green. If you take five percent of a route that only gets twenty requests per minute, waiting ten minutes might give you only around ten candidate requests. If your bug affects discounted orders, those requests might not exercise it at all. A quiet error panel with no candidate traffic is missing evidence, not a passing result.

Measure error rate and response time separately for each pool during the same window. Define the denominator for error rate: for example, production requests assigned to a backend, with failed upstream responses counted even when the application never logs them. Attribute errors that occur before backend selection separately; the Gateway itself may be broken. Compare a tail latency measure, such as the 95th percentile, only when you have enough observations to interpret it. Add at least one signal tied to the reason the service exists: for orders, check that customer-visible order lookups return the expected status, not just a `200`.

```mermaid
flowchart TD
    Shift["Set candidate weight"] --> Observe["Observe both pools"]
    Observe --> Harm["Safety limit crossed?"]
    Harm -->|"Yes"| Restore["Restore stable weights"]
    Harm -->|"No"| Evidence["Enough useful evidence?"]
    Evidence -->|"No"| Hold["Hold without promotion"]
    Evidence -->|"Yes"| Accept["Acceptance criteria met?"]
    Accept -->|"No"| Restore
    Accept -->|"Yes"| Promote["Advance one stage or verify final cutover"]
```

1. **Set candidate weight** specifies green’s intended relative share. Exposure begins as the data plane applies the change, and the observed share can vary. Record the image digest, route weights, and time of the change.
2. **Observe both pools** starts the comparison once telemetry confirms green is receiving traffic. Keep stable and candidate measurements separate.
3. **Safety limit crossed?** checks for damage you should not wait out, such as a failed critical order check or clear errors on the candidate.
4. A **Yes** sends you to **Restore stable weights**. Verify that traffic returned and that the affected metric recovered.
5. A **No** sends you to **Enough useful evidence?**. Check coverage, sample size, and measurement freshness before declaring the stage successful.
6. A **No** leads to **Hold without promotion**. Continue only within your observation budget; if the budget expires, return to stable or escalate explicitly.
7. A **Yes** leads to **Advance one stage** only if the acceptance criteria also pass. At the final stage, verify the full cutover and start the rollback window.

This is the wrong way to gate the shift. The sleep measures wall-clock time, and the GET samples whichever version the public route selects.

```bash
sleep 60
curl -fsS https://orders.example.com/orders/demo # Wrong: may only hit stable.
```

A useful gate has three outcomes: pass, fail, and insufficient evidence. In the following example, the input is a JSON report from your monitoring and synthetic-check systems. Start the report's window after confirming candidate traffic, and reject stale reports or reports for the wrong stage or digest before this check. `candidateRequests` and the two rates come from observations of the same window. `criticalCheckPassed` comes from a check that targets the candidate. All rates are fractions. The numbers below illustrate policy, not recommended production thresholds.

```bash
jq -r '
  if .criticalCheckPassed == false then "fail"
  elif .candidateRequests >= 100
       and .candidateErrorRate >= 0.05 then "fail"
  elif .candidateRequests < 1000
       or .candidateErrorRate == null
       or .stableErrorRate == null
       or .criticalCheckPassed != true then "hold"
  elif .candidateErrorRate > 0.01
       or (.candidateErrorRate - .stableErrorRate) > 0.005 then "fail"
  else "pass"
  end
' stage-report.json
```

Here a failed critical check triggers a stop without waiting for the full sample. A sustained difference between the pools can stop promotion even if the candidate is still below the absolute error ceiling. The release driver must interpret the string and act on it: `jq` printing `fail` does not by itself fail a GitHub Actions job. Validate the report schema before evaluation, and never substitute zero for a missing error rate. At `0:100`, a simultaneous blue baseline is no longer available; compare green with an absolute target and the recent baseline instead.

A five-percent trial is not a promise that only five percent of customers can be harmed. A candidate can exhaust a shared database connection budget, invalidate shared cache entries, or publish a bad event that other services consume. A small trial also tells you little about capacity at full traffic. Test the expected load separately, watch shared dependencies during every stage, and treat simultaneous degradation in both pools as a stop signal rather than evidence that the candidate is fine.

**Key points**
- Start the gate when candidate traffic is observable, not when the patch returns.
- Compare signals by pool and require both enough traffic and useful coverage.
- Stop on an early failure even if other evidence is missing. Otherwise, hold when required evidence is missing; never count it as a pass.
- Traffic weights limit routing exposure, not harm to shared dependencies.

## What Blue-Green and Canary Releases Are NOT

```mermaid
flowchart LR
    Switch["Traffic switch"] -->|"Changes"| Dest["Destination of new requests"]
    Switch -->|"Does not undo"| Writes["Committed writes"]
    Switch -->|"Does not cancel"| Work["In-flight work"]
    Switch -->|"Does not isolate"| Shared["Shared dependencies"]
```

1. A **Traffic switch** changes the **Destination of new requests** once the data plane applies the update.
2. A **Traffic switch** does not undo **Committed writes**. An order already changed in PostgreSQL stays changed.
3. A **Traffic switch** does not cancel **In-flight work**. Requests already forwarded can still finish in green.
4. A **Traffic switch** does not isolate **Shared dependencies**. Both pools can still compete for the same database, cache, or queue.

### Not a Database Rollback

Suppose blue reads `customer_note` and green reads `delivery_note`. Renaming the column during green's deployment breaks blue, even if blue serves all production traffic. Switching back then sends customers to a known-broken version.

```sql
ALTER TABLE orders RENAME COLUMN customer_note TO delivery_note; -- Wrong while blue reads the old name.
```

Instead, **expand** the schema by adding the new field while retaining the old one. Establish a transition in which both versions still agree on which value is authoritative. For example, keep reading `customer_note` during the trial and keep both values synchronized for every writer before relying on `delivery_note`. Writing both columns in green alone is not enough if blue can still update only the old column. Backfill existing rows in bounded batches, verify the two versions can coexist, and remove the old column only after the old version is no longer a rollback target. That last cleanup is the **contract** step.

```sql
ALTER TABLE orders ADD COLUMN delivery_note text; -- Expand without removing blue's field.
```

Even an additive change can wait on locks and interrupt traffic. Plan the migration separately from the routing change. Apply the same compatibility rule to messages and cached values: green must not publish a format blue cannot read if switching back is part of the recovery plan.

### Not an Instant Stop for Running Work

A route weight change does not recall an HTTP request, stop a WebSocket, or undo a background job. A long-lived stream may outlast the traffic switch. A retry might reach another pool after the first attempt already placed an order. If a client can retry a write, use an idempotency key, an identifier that lets the service recognize repeated attempts at the same operation and avoid performing it twice.

Keep the old pool available through a drain period, when existing work is allowed to finish. Give long-lived connections an explicit policy if you need them to move. Also decide who runs scheduled jobs and queue consumers. A green pool with zero HTTP traffic can still consume queue messages or start scheduled work if you deploy it with those duties enabled.

### Not a Fixed Customer Cohort

Five percent of requests is not necessarily five percent of users. One active customer can make many calls, and their next request can go to a different pool. If a workflow spans multiple requests, both versions must agree on session and order state. If you need the same customer to stay on green, assign them to a cohort, a named group selected by a stable rule such as a hash of an authenticated account ID. Enforce that assignment in a trusted routing layer. Don't assume a weighted route provides it, and don't let a public client select a privileged test route just by setting a header.

**Key points**
- Switchback changes routing; it cannot undo side effects.
- Keep data formats compatible until the rollback window closes.
- Plan for in-flight requests, scheduled work, and queue consumers separately.
- Use deliberate cohort assignment when the unit of exposure is a customer.

## Putting It All Together

The release job below handles the first shift, from an already bootstrapped blue pool to a five-percent green trial. It takes an image digest and commit from an earlier build. The runner has `kubectl`, `envsubst`, `jq`, and `curl`, an identity authorized in the `orders` namespace, and network access to the green Service. Use a runner configured for that access; a runner on the public internet cannot usually resolve or reach a cluster-local Service. The job targets a GitHub Actions environment named `production` and uses a concurrency group to prevent overlapping release jobs that share that group in the repository.

```mermaid
flowchart TD
    Image["Built image digest"] --> Job["Production release job"]
    Job --> Check["Check stored 100:0 backend weights"]
    Check -->|"Pass"| Deploy["Deploy and probe green"]
    Check -->|"Fail"| Stop["Stop without patching"]
    Deploy -->|"Pass"| Trial["Patch route to 95:5"]
    Deploy -->|"Fail"| Stop
    Trial -->|"Patch accepted"| Review["Confirm exposure, observe, and decide"]
    Trial -->|"Conflict or uncertain result"| Inspect["Inspect live state before retrying"]
    Review -->|"Pass"| Next["Advance with a new gate"]
    Review -->|"Fail or timeout"| Back["Restore blue weights"]
```

1. **Built image digest** identifies the exact image passed to **Production release job**. Promotion never rebuilds it.
2. **Check stored 100:0 backend weights** verifies the expected rule count and backend names, ports, and weights before staging. The release owner must verify beforehand that blue is stable and the data plane is not sending production traffic to green.
3. If **Deploy and probe green** observes rollout success and the expected probe response, the job attempts to **Patch route to 95:5**. The patch changes desired state, not live exposure synchronously.
4. If the stored-state check or green validation fails, the job stops without patching the route.
5. After an accepted patch, the owner uses backend telemetry to confirm candidate exposure before starting the observation window. On a conflict or uncertain result, inspect the stored route and actual traffic before retrying.
6. A **Pass** sends the owner to **Advance with a new gate**. Recheck measurements at each stage; a healthy five-percent trial doesn't establish that green can handle all traffic.
7. **Fail or timeout** leads to **Restore blue weights**. Reuse the warm blue pool, then verify the routing change and customer recovery.

The patch’s `resourceVersion` prevents a stale write to the route. It does not lock the route while green is being staged: another writer could expose green before validation even if the job’s later patch conflicts. GitHub Actions concurrency does not coordinate with cluster controllers or human operators. Maintain one route writer throughout staging and define how an emergency operator takes ownership.

```yaml
name: Start orders canary
on:
  workflow_dispatch:
    inputs:
      image:
        description: Published image reference including sha256 digest
        required: true
        type: string
      revision:
        description: Source commit built into the image
        required: true
        type: string

permissions:
  contents: read

concurrency:
  group: orders-production-release
  cancel-in-progress: false

jobs:
  start-canary:
    runs-on: [self-hosted, orders-release]
    environment: production
    steps:
      - uses: actions/checkout@v7
      - name: Stage green and shift five percent
        shell: bash
        env:
          POOL: green
          IMAGE: ${{ inputs.image }}
          REVISION: ${{ inputs.revision }}
        run: |
          set -euo pipefail
          [[ "$IMAGE" =~ ^[^[:space:]@]+@sha256:[0-9a-f]{64}$ ]]
          [[ "$REVISION" =~ ^[0-9a-f]{40}$ ]]

          route=$(kubectl -n orders get httproute orders -o json)
          jq -e '
            (.spec.rules | length) == 1 and
            (.spec.rules[0].backendRefs | map({name, port, weight})) == [
              {"name":"orders-blue","port":80,"weight":100},
              {"name":"orders-green","port":80,"weight":0}
            ]
          ' <<< "$route" > /dev/null
          version=$(jq -er '.metadata.resourceVersion' <<< "$route")

          envsubst '${POOL} ${IMAGE} ${REVISION}' < deploy/pool.yml |
            kubectl apply -f -
          kubectl -n orders rollout status deployment/orders-green --timeout=5m

          curl --fail --silent --show-error --max-time 5 \
            http://orders-green.orders.svc.cluster.local/orders/demo |
            jq -e --arg revision "$REVISION" \
              '.orderId == "demo" and .status == "CONFIRMED" and .revision == $revision'

          patch=$(jq -cn --arg version "$version" '
            {metadata:{resourceVersion:$version},spec:{rules:[{backendRefs:[
              {name:"orders-blue",port:80,weight:95},
              {name:"orders-green",port:80,weight:5}
            ]}]}}
          ')
          kubectl -n orders patch httproute orders --type=merge -p "$patch"
```

This merge patch replaces the `rules` array. That is appropriate for the dedicated single-rule manifest in this lesson; it is not a general way to edit a route with path matches, filters, or more rules. The revision probe checks one request to green, not every replica or the production ingress path. If the patch result is uncertain, read the live route and inspect traffic before retrying. If the workflow is canceled after the patch, the weights stay changed.

A human-operated trial needs a deadline, a named owner, and a stop procedure before you start it. For this route, if the release fails while blue is still warm and compatible, the owner can restore the original weights without changing an image:

```bash
kubectl -n orders patch httproute orders --type=merge -p \
  '{"spec":{"rules":[{"backendRefs":[
    {"name":"orders-blue","port":80,"weight":100},
    {"name":"orders-green","port":80,"weight":0}
  ]}]}}'
kubectl -n orders describe httproute orders
```

Confirm the data plane is sending new traffic back to blue and check that order lookups recover. Keep green available for investigation if it is not doing harmful background work. If you automate later stages, put the same checks in the release driver and enforce a deadline outside the runner that initiated the shift. A cleanup step cannot help if that runner disappears. After a successful full cutover, keep blue ready until you have enough evidence to close the rollback window. Only then scale it down or reuse it.

**Key points**
- Promote the same digest through every stage; do not rebuild it.
- Serialize normal releases and guard against concurrent route changes.
- Give a live trial a decision owner, a deadline, and a switchback path.
- Keep the old version warm and compatible until you close the rollback window.
