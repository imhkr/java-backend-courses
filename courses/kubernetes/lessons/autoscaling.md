# Autoscaling

At 09:00, the `orders-api` checkout service runs on three Pods, the Kubernetes units that run its Java containers. Each Pod can serve about 40 checkout requests per second within the team’s latency target. At 09:05, traffic reaches 240 requests per second. Requests start waiting before anyone has time to change the replica count.

The team adds a Horizontal Pod Autoscaler, or HPA, which changes how many copies of the application should run. Its first rule watches CPU. That helps when checkout is busy calculating prices, but not when most requests are waiting for PostgreSQL. During one incident, latency rises while CPU stays below the target.

The next version also watches request rate. It asks for more copies when the incoming work exceeds what the current copies can handle. The team keeps three warm copies and sets an upper bound based on how many database connections the service can afford.

The next promotion still exposes a delay: an autoscaler can ask for more Pods before the cluster has room for them or the Java application is ready to receive traffic. The team learns to measure those delays separately instead of treating the replica count as a capacity reading.

**Autoscaling is a feedback loop that measures workload demand or resource use, adjusts requested capacity, and repeats after giving the system time to respond.**

## Choose a Signal That Explains the Work

Horizontal scaling changes the number of application copies. A Deployment manages those copies; a replica is one desired copy, usually represented by one Pod. The HPA writes the desired replica count. It does not start the Java process or route requests to it.

A metric is a measurement collected over time. For `orders-api`, CPU is a resource metric: it tells you how much processor time the containers use. Request rate is a workload metric: it tells you how quickly requests arrive. Choose a metric that changes when more copies would actually help. Adding Java processes can spread price calculations across more CPUs; it cannot make a database lock disappear.

The distinction between *offered* and *completed* requests matters under load. Offered rate counts requests arriving at the service boundary, before they wait for the application. Completed rate counts requests that finish. If ten threads are stuck on slow queries, completions can fall just when demand rises. Scaling on completions alone can misread that slowdown as a quiet period.

```mermaid
flowchart LR
    A["Checkout traffic"] --> B["Offered request rate"]
    A --> C["Java work"]
    C --> D["Pod CPU"]
    B --> E["HPA"]
    D --> E
    E --> F["Deployment replica count"]
```

1. **Checkout traffic** raises the **Offered request rate** when the gateway counts incoming attempts, before the application finishes them.
2. **Checkout traffic** also produces **Java work** when requests reach an application copy.
3. **Java work** consumes **Pod CPU** when the application is executing; time spent waiting for a dependency need not raise CPU by the same amount.
4. **Offered request rate** and **Pod CPU** reach the **HPA** through separate metrics APIs. The controller computes a replica recommendation for each.
5. The **HPA** uses the larger recommendation, subject to its bounds and rate limits, to update the **Deployment replica count**.

For CPU utilization, the denominator is the CPU *request*: the amount of CPU the scheduler accounts for when placing a container. A request of `500m` means half a CPU. A `60%` target with that request means about `300m` of CPU use per Pod in the simple case of identical single-container Pods. It does not mean 60% of the node or 60% of the container’s CPU limit. A CPU limit, if set, is a separate runtime constraint that can throttle the container.

For offered load, suppose a load test shows that a warm Pod can sustain 40 requests per second at the required latency, with the real mix of checkouts and the real database constraints. Use that as the initial target, not as a constant of the application. A change to the pricing rules, cache hit rate, or mix of endpoints can invalidate it. Count the requests that are useful to scale for: if gateway retries are creating much of the measured traffic, also track original attempts so you can tell demand from retry amplification.

**Key points**
- Choose a signal that rises when adding Pods would help.
- CPU utilization compares usage with CPU requests, not limits.
- Count offered work before it waits; completions can fall during overload.

## Configure the Scaling Loop

Start with a Deployment that can produce interchangeable Pods. This example assumes `checkout/orders-api:1.4.0` is an image your cluster can pull and that PostgreSQL connection settings are supplied separately. The Java application listens on port `8080`; its Spring Boot Actuator readiness endpoint tells Kubernetes when the application can receive traffic. The CPU request gives the scheduler a placement input and the HPA a utilization denominator.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: orders-api
spec:
  replicas: 3
  selector:
    matchLabels:
      app: orders-api
  template:
    metadata:
      labels:
        app: orders-api
    spec:
      containers:
        - name: orders-api
          image: checkout/orders-api:1.4.0
          ports:
            - name: http
              containerPort: 8080
          resources:
            requests:
              cpu: 500m
              memory: 768Mi
            limits:
              memory: 1Gi
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: http
            periodSeconds: 5
```

In `application.yml`, enable the Actuator health probes and put a ceiling on each Pod’s database connection pool. This example assumes the application includes Actuator and uses HikariCP, the JDBC connection pool. The pool cap limits how many database connections a single copy can hold; it does not limit the number of requests waiting to borrow one.

```yaml
management:
  endpoint:
    health:
      probes:
        enabled: true
spring:
  datasource:
    hikari:
      maximum-pool-size: 8
```

Use `autoscaling/v2` to give one HPA both metrics and explicit scaling behavior. The `Resource` metric needs the resource metrics API, commonly served by Metrics Server. The `External` metric needs a separate adapter: a component that serves Kubernetes metric requests using measurements from another monitoring system. Here the adapter must expose `checkout_requests_per_second` as an aggregate offered rate and honor `service: orders-api`. Applying the HPA does not install that adapter or create the metric. A source that exports a cumulative request count needs a rate calculation before the adapter returns it.

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: orders-api
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: orders-api
  minReplicas: 3
  maxReplicas: 12
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 60
    - type: External
      external:
        metric:
          name: checkout_requests_per_second
          selector:
            matchLabels:
              service: orders-api
        target:
          type: AverageValue
          averageValue: "40" # One replica per 40 offered requests per second.
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0
      policies:
        - type: Pods
          value: 4
          periodSeconds: 60
    scaleDown:
      stabilizationWindowSeconds: 300
      policies:
        - type: Pods
          value: 1
          periodSeconds: 60
```

`AverageValue` matters here: the adapter returns a total for the service, and the target of `40` is per replica. An adapter that returns an already averaged per-Pod value under the same metric name would change the meaning of the calculation. Verify the metric contract independently of the HPA. At 240 requests per second, the demand-based recommendation in steady conditions is six replicas. If CPU instead recommends eight, the controller starts from eight before applying the scaling behavior.

```mermaid
flowchart TD
    A["CPU recommendation"] --> C["Larger recommendation"]
    B["Request rate recommendation"] --> C
    C --> D["Bounds and scaling behavior"]
    D --> E["Desired replicas"]
    E --> F["Ready replicas later"]
```

1. **CPU recommendation** estimates the replica count needed to bring utilization toward `60%`.
2. **Request rate recommendation** estimates the replica count needed to bring offered load toward 40 requests per second per copy.
3. **Larger recommendation** takes the higher of the two valid results so either signal can call for scale-up.
4. **Bounds and scaling behavior** constrain that result to the configured floor, ceiling, stabilization, and rate policies.
5. **Desired replicas** is the count requested from the Deployment. **Ready replicas later** are the copies that have actually started and passed readiness; they need not match the desired count yet.

The Deployment’s `replicas: 3` is a bootstrap value, not a value to enforce repeatedly. Once the HPA owns the count, stop managing that field through subsequent deployments. If a delivery reconciler keeps writing three while the HPA writes six, the two controllers fight. When changing an existing apply workflow, inspect the field ownership and the diff first: removing a previously managed field can itself cause a one-time change. Watch the live count during that handoff.

**Key points**
- Install and verify the metrics APIs separately from the HPA.
- Use `AverageValue` for a total demand signal with a per-replica target.
- Give one controller ownership of the steady-state replica count.
- A desired count is not a readiness guarantee.

## Under the Hood

The `scaleTargetRef` in the YAML points to the Deployment, not to a Service or a metric source. Kubernetes stores the HPA object through the API server. Inside `kube-controller-manager`, the `HorizontalController` watches HPA objects and processes them from a work queue. The controller does not create a thread inside each Java process or wait for a request to cross the threshold. It revisits each HPA on its synchronization schedule, ordinarily every 15 seconds unless the control plane changes that setting. Metrics collection has its own schedule, so successive reconciliations can see the same sample.

```mermaid
sequenceDiagram
    participant H as HPA controller
    participant A as API server
    participant M as Metrics API backends
    participant D as Deployment controller
    participant R as ReplicaSet controller
    participant S as Scheduler
    participant K as Kubelet
    H->>A: Read Deployment scale
    A-->>H: Desired and reported counts, Pod selector
    opt Enabled target within replica bounds
        H->>A: Request CPU and external request-rate metrics
        A->>M: Forward metrics API requests
        M-->>A: Samples or errors
        A-->>H: Return metrics API responses
    end
    opt Controller decides to change desired count
        H->>A: Write desired Deployment scale
        A-->>D: Deployment change via watch
        D->>A: Set ReplicaSet desired counts
        A-->>R: ReplicaSet change via watch
        R->>A: Create or delete Pod objects
        opt New Pod created
            A-->>S: New Pod via watch
            opt Suitable node found
                S->>A: Bind Pod to node
                A-->>K: Assigned Pod via watch
                K->>A: Report Pod status, including readiness
            end
        end
    end
```

1. The **HPA controller** asks the **API server** for the Deployment’s `scale` subresource, a small API view for reading and changing replica counts.
2. The **API server** returns the desired and reported replica counts and the Pod selector, which selects Pods by their labels.
3. For an enabled target within its replica bounds, the **HPA controller** requests CPU and external request-rate metrics through the **API server**, which forwards those requests to the registered **Metrics API backends**.
4. The **HPA controller** combines usable CPU samples with information about the selected Pods, computes recommendations from the available metrics, and applies the scaling rules.
5. The **HPA controller** writes scale only if it decides on a different desired count. It can also correct an out-of-bounds count directly, without consulting metrics or applying rate policies. With a positive minimum, a desired count of zero suspends autoscaling instead.
6. The **Deployment controller** observes a successful scale write through its watch and adjusts the desired counts of one or more ReplicaSets. The scale write does not synchronously create Pods.
7. The **ReplicaSet controller** observes the ReplicaSet change and creates or deletes Pod objects through the **API server**. A ReplicaSet maintains a count of Pods from a particular template.
8. The **Scheduler** watches for new Pods and binds one when it finds a suitable node. The node’s **Kubelet** sees the assignment, starts the containers, and reports Pod status, including readiness, to the **API server**.

At reconciliation, the CPU path selects the Pods belonging to the target workload. Metrics Server, when installed, collects container resource use from kubelets and exposes it through `metrics.k8s.io`. The HPA pairs usable CPU measurements with the CPU requests from the Pods. For the request-rate path, it reads `external.metrics.k8s.io` using the metric name and selector. That adapter is responsible for the monitoring query and units. The controller does not call `/actuator/health/readiness` or a Java metrics endpoint to calculate desired scale.

The controller’s `ReplicaCalculator` works out how far the observed metric is from its target. In the straightforward CPU case with three identical, ready Pods and complete measurements, `90%` observed utilization against a `60%` target gives a ratio of `1.5`. Multiplying three by `1.5` and rounding up gives five replicas. A small deviation near the target can be ignored by the controller’s tolerance, which prevents a replica change at every minor fluctuation. For the example’s aggregate external rate of 240 and a target of 40 per copy, the demand recommendation is six when the workload has settled and the controller acts on the ratio. Six wins over five before the behavior rules apply.

CPU samples from newly started or not-yet-ready Pods are treated specially so startup spikes do not automatically look like sustained workload. Missing per-Pod metrics also change the calculation. For a candidate scale-up, the controller conservatively treats missing observations as zero usage; for a candidate scale-down, it assumes enough usage to dampen the cut. If the adjusted ratio reverses the direction of the change or brings it within tolerance, the controller can leave the replica count alone. This is separate from a whole metric source failing: with multiple metrics, a valid scale-up recommendation can still be used when another metric errors, but an error can block a scale-down that the remaining metrics recommend. An error is not evidence of zero demand.

Stabilization and rate limits act on the recommendations that survive those checks. With the example’s five-minute downscale stabilization window, the controller considers the highest recent recommendation before reducing replicas. A quiet sample can still lead to an immediate or partial cut if the window has no recommendation that supports retaining the current count. The window operates on recommendation history, not on a timer attached to a Pod. The rate policies use recorded additions and removals to reconstruct the count at the start of each rolling 60-second period, then limit the net increase to four replicas or the net decrease to one.

After the scale write, a different set of loops does the work. The Deployment controller adjusts the ReplicaSet’s desired count. The ReplicaSet controller creates Pod objects. The scheduler looks for a node that can accommodate their resource requests and other placement constraints. If there is none, the Pods wait. On a suitable node, the kubelet starts the containers. The Java process starts, Spring builds its application context, and the readiness probe eventually succeeds. For a Service that selects these Pods, EndpointSlices represent the backend addresses and their readiness; ordinarily the Pod becomes eligible for new Service traffic after readiness is reflected there. None of those steps is a guarantee made by the HPA’s scale write.

### See It Yourself

Run the watches in separate terminals during a controlled load test. `kubectl describe hpa` gives you the metric values, scaling conditions, and recent events. Compare the Deployment’s desired count with its ready count, then watch the individual Pods to see which part of the path is taking time.

```bash
kubectl describe hpa orders-api
kubectl get hpa orders-api --watch
kubectl get deployment orders-api --watch
kubectl get pods -l app=orders-api --watch
```

When the CPU metric is unavailable, check the resource metrics API directly. For the external metric, query the external metrics API using the HPA’s namespace and the metric name and selector from its spec; this example assumes the workload runs in `default`. The encoded selector asks for the `service=orders-api` series. If the API is missing, returns an error, or serves a value with the wrong units, fix that before tuning the target.

```bash
kubectl get --raw '/apis/metrics.k8s.io/v1beta1/namespaces/default/pods'
kubectl get --raw '/apis/external.metrics.k8s.io/v1beta1/namespaces/default/checkout_requests_per_second?labelSelector=service%3Dorders-api'
```

**Key points**
- The HPA reads metrics and writes scale; other controllers deliver ready Pods.
- Missing samples can dampen a recommendation; a failing metric can block scale-down.
- Stabilization uses recommendation history, while rate policies limit changes to the desired count.
- Compare the metric, desired count, and ready count to locate delays.

## Design for Load, Not Just for the Graph

Imagine a burst from 120 to 400 requests per second. At the target of 40 per Pod, the raw demand recommendation is ten. Starting at three with no scaling events in the previous 60 seconds, the example’s scale-up policy allows four additions on the first write, so the desired count can reach seven before it can reach ten. When those four Pods are created, they still have to fit on nodes, start Java, and pass readiness. If the burst is shorter than that path, it may be over before any of the new copies help. A higher minimum, planned capacity for a known event, or a bound on accepted work can help where reactive scaling cannot.

Now check the database budget. Suppose `orders-api` can safely hold 120 connections after reserving capacity for other users. The following is the wrong change to `application.yml`: at 12 replicas, the pools alone could permit 240 connections.

```yaml
spring:
  datasource:
    hikari:
      maximum-pool-size: 20 # Wrong: 12 replicas could open 240 connections.
```

Use the per-Pod cap from the working configuration. A rolling update also matters: at a desired count of 12, a Deployment using `maxSurge: 25%` can ask for three extra Pods during the rollout. Fifteen pools of eight already account for 120 connections, with no margin for terminating copies that still hold connections. To create headroom, lower the replica ceiling, reduce the rollout surge, or allocate fewer connections per pool. For a hard limit of 120, budget for a demonstrable bound on draining copies too, or enforce a shared connection limit that covers every checkout path to PostgreSQL. Check that the smaller pool still lets a Pod reach the throughput target. The choice trades connection headroom for either throughput per Pod or rollout speed.

```mermaid
flowchart TD
    A["Offered demand rises"] --> B["HPA raises desired count"]
    B --> C["New Pod objects"]
    C -->|"After placement, startup, and readiness"| D["Ready capacity"]
    C -->|"Once the application starts opening its pool"| E["Database connections"]
    E -->|"If saturation causes waits"| F["Pool or database waits"]
    F --> G["Slow checkout responses"]
```

1. **Offered demand rises** when the gateway sees more incoming checkout requests.
2. **HPA raises desired count** if the demand recommendation exceeds the current count and the policies permit the increase.
3. The ReplicaSet controller creates **New Pod objects**. They can remain Pending if no suitable node has room.
4. **Ready capacity** increases after new copies are placed, start, and pass readiness.
5. **Database connections** can increase as the application opens or fills its pools, even before the Pod passes readiness. That cost is not captured by the HPA’s replica recommendation.
6. **Pool or database waits** can increase when requests compete for pooled connections or the database cannot keep up with the added work.
7. **Slow checkout responses** follow when requests wait to borrow connections or for database work to finish. More Pods can therefore increase ready application capacity and still make checkout slower.

The wrong CPU optimization is to lower requests solely so the HPA reacts sooner. At `100m` requested CPU, the same `300m` usage reads as `300%` instead of `60%`, and the scheduler is told to reserve less CPU for placement. Those two changes can pack more busy Java processes onto the same node and increase contention, even though the HPA graph now looks more responsive.

```yaml
resources:
  requests:
    cpu: 100m # Wrong when chosen only to inflate HPA utilization.
```

```yaml
resources:
  requests:
    cpu: 500m # Size for placement, then tune the HPA target separately.
```

Check placement before adjusting the HPA again. A Pending Pod is one that has not yet finished the steps required to run; `kubectl describe pod` shows whether scheduling is the problem. A node autoscaler, if installed, may add capacity for Pods that cannot be scheduled, but cloud quotas, node group limits, and provisioning time still apply. If Pods are placed and not ready, investigate startup and probe failures instead. If Pods are ready but latency remains high, inspect latency at the database and pool waits before raising `maxReplicas`.

```bash
kubectl get pods -l app=orders-api -o wide
kubectl describe pod -l app=orders-api
kubectl get events --field-selector reason=FailedScheduling
```

**Key points**
- Size warm capacity for the load that arrives before new Pods can serve.
- Budget database connections for steady replicas, rollout overlap, and draining copies.
- Set CPU requests for placement; tune scaling sensitivity with the metric target.
- Diagnose Pending Pods, unready Pods, and slow ready Pods as different failures.

## What Autoscaling Is NOT

### It Is Not Admission Control

Admission control here means deciding how much application work to accept before it builds an unbounded wait. The HPA changes future capacity. It cannot reject the next checkout request or shorten the line of threads waiting for a connection. Set a deadline for waiting on the JDBC pool and translate pool exhaustion at the application boundary into an intentional overload response instead of allowing requests to stack up. If a client retries checkout, make the operation safe to retry and enforce a retry budget; otherwise shedding load can trigger more load.

```yaml
spring:
  datasource:
    hikari:
      maximum-pool-size: 8
      connection-timeout: 500 # Bound the wait to borrow a connection, in milliseconds.
```

The pool timeout is not a query timeout and does not cap the number of waiting requests. If your request deadline is shorter than the sum of pool wait, query time, and response time, the caller may give up before the application does. Put a bound on in-flight work or its queue as well, and choose component timeouts that fit the request deadline.

### It Is Not Node Provisioning

The HPA can request ten replicas even if the nodes can place only seven. Adding nodes is a separate control loop. If that loop is absent or cannot add a suitable node, asking for more replicas does not make the missing CPU or memory appear. Even when a node can be provisioned, it has to join the cluster and the Pods still have to start.

### It Is Not Vertical Sizing

Vertical sizing changes the CPU or memory allocated to a single Pod. It addresses problems like one Java process having too little memory for its working set or needing a larger CPU allocation to handle a single request efficiently. Horizontal scaling makes more copies of the same configuration. Twelve undersized processes can fail in the same way as three. If a vertical resizer changes CPU requests while the HPA uses CPU utilization, it also changes the denominator of that scaling metric. Treat the two policies as coupled rather than tuning them independently.

```mermaid
flowchart TD
    A["Observed bottleneck"] --> B["Too much in-flight work"]
    A --> C["Pods cannot fit"]
    A --> D["One Pod is undersized"]
    B --> E["Admission control"]
    C --> F["Node capacity"]
    D --> G["Vertical sizing"]
```

1. **Observed bottleneck** leads to **Too much in-flight work** when requests pile up faster than the service can finish them, regardless of the desired replica count.
2. **Too much in-flight work** calls for **Admission control** to bound waiting and protect work the service has already accepted.
3. **Observed bottleneck** leads to **Pods cannot fit** when Pods are unscheduled and placement events show inadequate room on suitable nodes.
4. **Pods cannot fit** calls for reviewing **Node capacity** and the constraints that govern which nodes are suitable.
5. **Observed bottleneck** leads to **One Pod is undersized** when an individual copy cannot handle the workload it is supposed to serve.
6. **One Pod is undersized** calls for **Vertical sizing** and a fresh test of the application’s resource needs and throughput.

**Key points**
- Admission control protects the service while new capacity is still on its way.
- Node provisioning and replica scaling solve different capacity problems.
- Fix per-Pod sizing before assuming more copies will meet the latency target.

## Putting It All Together

Apply the Deployment and HPA after the cluster’s metrics APIs and the Java image are in place. Run the load from a test client or a staging gateway that measures offered requests before they enter the app. Record four timestamps: when offered load rises, when the desired count changes, when the extra Pods become ready, and when checkout latency recovers. Those timestamps show which measured interval was longest. To identify its cause, correlate metric timestamps and HPA events with Pod scheduling events, Java startup logs, probe results, and dependency traces.

```bash
kubectl apply -f deployment.yml
kubectl apply -f hpa.yml
kubectl wait --for=condition=Available deployment/orders-api --timeout=180s
kubectl get hpa orders-api
kubectl get deployment orders-api \
  -o custom-columns=DESIRED:.spec.replicas,READY:.status.readyReplicas
```

The `Available` condition is a Deployment availability check, not proof that every requested copy is ready. Compare the two counts throughout the test. Start with a sustained step from 120 to 240 requests per second. Six is the demand-only recommendation at 240; the actual desired count can differ if CPU recommends more, tolerance suppresses a change near target, or a policy constrains it. Repeat with a burst shorter than the measured startup delay, and check whether the warm floor and admission controls can carry it without a large queue.

```mermaid
flowchart LR
    A["Raise offered load"] --> B["Watch metric and desired count"]
    B --> C["Watch ready count"]
    C --> D["Check checkout and database"]
    D --> E["Remove offered load"]
    E --> F["Verify gradual scale-down"]
```

1. **Raise offered load** from the normal baseline to a known rate so the expected demand recommendation can be calculated.
2. **Watch metric and desired count** to confirm the measurement reaches the controller and the requested replicas change within the configured behavior.
3. **Watch ready count** to measure the separate time it takes for placement, startup, and readiness.
4. **Check checkout and database** to verify that more ready copies improve checkout latency without increasing database waits beyond the service’s budget.
5. **Remove offered load** once the system is stable to test the other direction of the loop.
6. **Verify gradual scale-down** by watching the desired and ready counts converge toward the minimum without a renewed latency spike or interrupted checkout work.

Test degradation as deliberately as growth. In staging, arrange for the external metric to return an error while CPU remains available. Confirm that a valid CPU signal can still request more replicas and that a CPU-only recommendation to shrink does not silently treat the missing request-rate measurement as zero. Restore the adapter, then verify which metric values and conditions return to normal. Finally, let the system sit at the ceiling long enough to see whether the service rejects excess work predictably. Reaching `maxReplicas` is a point to investigate, not an instruction to raise it.

The configuration is ready when it protects checkout during both the time it takes to add capacity and the time it takes to remove it. If it does not, change the part that failed: the metric for a bad decision, warm capacity for a startup delay, node headroom for unscheduled Pods, or the application and database budgets for slow ready Pods.

**Key points**
- Measure the delay from offered load to desired replicas, then to ready capacity.
- Test sustained load, short bursts, metric loss, and scale-down.
- Accept higher replica counts only when they improve checkout within the database budget.
