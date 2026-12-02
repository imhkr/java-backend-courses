# Logs, Metrics and Debugging in a Cluster

At 14:07, checkout requests start timing out. The `checkout-api` Deployment has three Pods, all marked ready. You run `kubectl logs deployment/checkout-api` and see ordinary requests finishing. You check CPU and find nothing unusual. Customers are still waiting eight seconds for an answer.

Then you read logs from all three Pods and keep the source on each line. Most failures come from one Pod. Its Java process reports that inventory calls are expiring, even though its CPU use is low. The first command sampled one Pod; the second measured CPU, not waiting.

You compare request counts and latency by Pod. One Pod has a much higher fraction of requests exceeding the checkout deadline. Before restarting it, you save its logs and take two Java thread dumps. The same group of request threads is waiting to acquire an outbound connection in both snapshots.

That still leaves a question: are slow inventory calls holding connections, or is checkout failing to return them? You compare the connection pool’s active, idle, and pending counts with inventory’s own latency. Now you have a testable explanation and evidence you can compare after a fix.

**Cluster observability is the ability to explain a running system’s behavior by connecting logs, metrics, and targeted runtime observations to the same workload and time window.**

## Start With the Incident, Not the Tool

A log is a record of something that happened. A metric is a numeric measurement collected over time. A runtime observation is a snapshot or controlled test, such as a thread dump or a DNS lookup from a specific Pod. These signals answer different questions: what failed, how widely it failed, and what the affected process can do right now.

Start with one statement you can disprove: “Between 14:07 and 14:12 UTC, requests to the checkout endpoint slowed down on one replica.” Use UTC because it gives your logs, charts, and incident notes the same clock convention. Use a replica breakdown because an average across the Deployment can hide one bad Pod.

A container restart replaces a process without necessarily replacing its Pod. A Deployment rollout can replace existing Pods with new ones; a rollback can also reuse Pods that are still running. The distinction matters: the same Pod name can have two relevant container executions, while a new Pod may have neither the logs nor the process state you need.

```mermaid
flowchart TD
    Q["Checkout timeouts"] --> S["Scope by route and time"]
    S --> M["Metrics by Pod"]
    M --> L["Logs from affected Pod"]
    L --> R["Runtime snapshot"]
    R --> V["Verify the explanation"]
```

1. **Checkout timeouts** give you a user-visible symptom. A ready Pod does not tell you whether checkout finishes within its deadline.
2. **Scope by route and time** limits the investigation to checkout requests in the incident window.
3. **Metrics by Pod** show whether the change affects one replica or the whole workload and whether that replica handled enough traffic for the comparison to matter.
4. **Logs from affected Pod** give you specific timeout messages and timestamps to compare with the metric change.
5. **Runtime snapshot** lets you inspect a live symptom, such as several threads blocked at the same connection-pool call site.
6. **Verify the explanation** means checking what else the hypothesis predicts. If slow inventory calls are exhausting the pool, look for connections staying checked out while pool waiters accumulate. A chart based on completed calls may show the slowdown only after those calls finish.

Use an explicit Kubernetes context, which identifies the cluster and credentials for a command. Then specify the namespace and the container. This lesson uses the `production` context, the `shop` namespace, and a Java container named `app`. The Deployment gives its Pods the label `app=checkout-api`.

```bash
kubectl --context production -n shop get pods \
  -l app=checkout-api -o wide
```

The output tells you which Pods exist now, where they run, and whether containers have restarted. Save it with your incident notes. If a Pod disappears later, a fresh listing cannot tell you which node hosted it during the incident.

**Key points**
- Scope the problem by route, replica, and time before selecting a tool.
- Metrics show the distribution of failures; logs and runtime observations help explain it.
- Capture Pod identity and restart counts before changing the workload.

## Collect the Right Evidence

The Spring Boot application writes operational logs to standard output and exposes metrics with Actuator, Boot’s production-endpoint module. Add `org.springframework.boot:spring-boot-starter-actuator` and `io.micrometer:micrometer-registry-prometheus` to the application. The first instruments supported parts of the application; the second makes Micrometer’s measurements available in a format Prometheus can scrape. A scrape is a periodic HTTP request that reads metric values.

Use structured logs: each log event is written as a machine-readable record instead of a line whose fields must be recovered by parsing free text. Set the format in `application.yml`:

```yaml
spring:
  application:
    name: checkout-api

logging:
  structured:
    format:
      console: ecs
  level:
    root: INFO

management:
  server:
    port: 8081
  endpoints:
    web:
      exposure:
        include: health,prometheus
  metrics:
    distribution:
      slo:
        http.server.requests: 250ms,1s,2s
```

`ecs` selects Boot’s Elastic Common Schema JSON format. The `slo` setting configures histogram boundaries: the application counts how many timed requests finish at or below 250 milliseconds, one second, and two seconds. Use boundaries that answer an operational question. Here, the two-second bucket lets you calculate the fraction that exceeded checkout’s deadline.

Exposing an endpoint in Boot does not configure Prometheus to discover it, and a different port is not an access control. Configure your platform’s scraper to discover each replica and reach port `8081`. Keep that port out of public routing and enforce access from the monitoring system. Do not scrape the workload through a single load-balanced Service address: successive reads can come from different replicas and look like one counter repeatedly resetting.

```mermaid
flowchart LR
    A["Checkout request"] --> B["Java app"]
    B --> C["JSON console log"]
    C --> D["Log collector"]
    B --> E["Micrometer timer"]
    E --> F["Prometheus endpoint"]
    G["Prometheus"] --> F
```

1. **Checkout request** enters the **Java app**, which handles the request and may call inventory.
2. **Java app** emits a **JSON console log** for a useful application event, such as an exhausted inventory-call deadline.
3. **Log collector** reads the console records from the node and forwards them to a backend. A collector and a retention policy are platform components, not effects of the Boot configuration.
4. **Java app** also updates a **Micrometer timer** for instrumented HTTP requests. The timer records completed requests and their durations.
5. **Prometheus endpoint** exposes the timer’s count, total duration, and configured buckets in scrape format.
6. **Prometheus** initiates the scrape of the **Prometheus endpoint** on each target. Give its stored series a Pod label so you can compare replicas later.

A metric label is a property such as `method`, `uri`, or `pod` that identifies a series. A series stores successive values for one combination of labels. Use the route template `/api/checkout/{orderId}` as the label, not the actual order ID. Each distinct order ID would create a separate series, multiplying the memory and storage used by the application and monitoring backend. Keep request identifiers in logs if your data policy permits it; never use them as metric labels.

The following Prometheus query compares the fraction of completed checkout requests that took longer than two seconds. It assumes the scraper attaches `namespace` and `pod` labels and Spring reports the matched route template as `uri`. Confirm those labels in your environment before saving the query. The `rate` function estimates a counter’s per-second increase over five minutes and accounts for counter resets.

```promql
1 -
(
  sum by (pod) (
    rate(http_server_requests_seconds_bucket{
      namespace="shop", uri="/api/checkout/{orderId}", le="2.0"
    }[5m])
  )
  /
  sum by (pod) (
    rate(http_server_requests_seconds_count{
      namespace="shop", uri="/api/checkout/{orderId}"
    }[5m])
  )
)
```

The numerator estimates the per-second rate of requests that finished at or below the deadline; the denominator estimates the per-second rate of all completed requests for that route. Inspect the denominator separately. One slow request out of one is not the same incident as hundreds of slow requests per minute. Also, a request still waiting when Prometheus scrapes is not counted as a completed slow request. Use an in-flight request gauge or the pool’s waiting count if you need evidence while calls are still stuck. A gauge reports the current value rather than accumulating events.

**Key points**
- Structured console logs and per-Pod metrics answer different questions.
- Scrape replicas individually and keep metric labels bounded.
- Interpret a slow-request fraction together with traffic volume and in-flight work.

## Under the Hood

`kubectl logs` is a remote file-read operation mediated by Kubernetes. It does not log in to the Java process, and it does not search your log backend. To see why logs can be absent even when a container ran, follow the request from the command to the node.

```mermaid
sequenceDiagram
    participant K as kubectl
    participant A as API server
    participant N as kubelet
    participant F as Log file
    K->>A: GET Pod log subresource
    A->>N: Request container logs
    N->>F: Open and read records
    F-->>N: Stream log records
    N-->>A: Stream requested output
    A-->>K: Return log response
    K->>K: Write log output to stdout
```

1. **kubectl** sends a request for the Pod’s log subresource to the **API server**. A subresource is a specific operation exposed under a resource; reading `pods/log` needs its own authorization even if you can list Pods.
2. **API server** checks authorization, resolves the Pod’s assigned node, and requests logs from that node’s **kubelet**, the agent responsible for the containers on the node.
3. **kubelet** identifies the requested container execution and opens its **Log file**. The container runtime created the file from the container’s standard output and standard error.
4. **Log file** supplies records to **kubelet**, which reads the stored timestamps and stream information and selects output according to options such as `--since` and `--tail`.
5. **kubelet** returns the selected output to the **API server**. With `--follow`, that request stays open to deliver new records.
6. **API server** returns the stream to **kubectl**, which writes it to your terminal or the file you redirected it into.

At container startup, kubelet passes logging information to the runtime through the Container Runtime Interface, or CRI, the contract between kubelet and runtimes such as containerd. The runtime captures the process’s output streams and records them in a line-oriented format with timestamps and stream identifiers. On Linux, Kubernetes conventionally places Pod logs under `/var/log/pods`. A Spring Boot JSON event is the payload inside a runtime log record; the JSON format does not replace the outer runtime format.

The log file lives on the node, not in the Pod object stored by the control plane. Kubelet rotates container logs according to its configuration; rotation closes out a file and continues logging into a fresh one. `kubectl logs` exposes only the latest file for the selected execution. `--previous` changes the container execution being read, not the rotated file being read. A node outage, Pod deletion, or rotation can therefore remove evidence from `kubectl logs` even when a cluster log collector already forwarded it.

There are also two timestamps to distinguish. The JSON timestamp describes when the Java logging system created the event. `kubectl logs --timestamps` adds the timestamp from the runtime’s log record. Those times can differ because of buffering or scheduling. Across nodes, clock skew can also make adjacent events look reversed. Use the timestamps to bound the investigation, not to prove that two calls ran in a particular order.

The metrics path has different ownership and timing. On startup, Boot configures a Micrometer `MeterRegistry` and exposes the Prometheus endpoint if it is enabled and exposed. A meter is an in-process instrument. A `Timer` is the meter for durations. Its identity includes a name and labels; a particular route’s meter need not exist until the first measurement for that label combination.

At request time, Spring MVC runs the handler, and HTTP server instrumentation records the completed observation. An observation is Micrometer’s representation of an operation and its timing. The timer updates in-memory aggregates such as count, total duration, and bucket counts. Recording a timer measurement does not issue a network call to Prometheus. When Prometheus scrapes, a separate HTTP request to the application reads the current measurements and serializes them. Prometheus stores the resulting samples outside the Pod, so a JVM restart resets local counters without erasing samples already collected.

`kubectl top` does not read that history. It uses the Kubernetes resource metrics API, `metrics.k8s.io`, commonly provided by Metrics Server. Metrics Server obtains recent CPU and memory measurements from kubelets and serves them through the API server’s aggregation layer, which routes requests for that API group to its provider. CPU is derived from usage over a recent sampling window, and memory is reported as working set, an estimate of memory in active use. Neither is a measure of how long Java request threads spend waiting for a connection.

An interactive inspection takes another path. `kubectl exec` requests the Pod’s `exec` subresource. If authorized, the API server and kubelet arrange a stream to a new process in the selected container through the runtime. There is no shell unless you explicitly start one. If you run `jcmd`, the newly started tool attaches to the JVM and requests a diagnostic command. It must be able to see the target process and run with compatible user permissions. It does not reuse the process that serves checkout requests.

A traditional thread dump can report thread states and stack frames. The virtual-thread-oriented dump collects stacks without pausing the whole application, so different stacks can reflect different instants. With Java 25, decide which threads you need before choosing the command. `Thread.print` is useful for inspecting platform threads, which are backed by operating-system threads. For virtual threads, which the JVM schedules onto platform threads, use `Thread.dump_to_file`. A stack parked in pool acquisition is evidence of waiting, not evidence of which code is holding the connection.

### See It Yourself

Read logs by Pod and prefix each line with its source. Without prefixes, interleaved logs from multiple Pods are easy to misattribute. Specify `--tail` explicitly because selector-based reads have a default tail limit.

```bash
kubectl --context production -n shop logs -l app=checkout-api \
  -c app --since=15m --tail=200 --timestamps --prefix
```

Set `POD` to the affected Pod’s full name from the listing and compare that Pod’s current and previous container executions. A previous execution is available only if the runtime still retains it.

```bash
kubectl --context production -n shop logs "$POD" \
  -c app --previous --timestamps --tail=200

kubectl --context production get --raw \
  /apis/metrics.k8s.io/v1beta1/namespaces/shop/pods

kubectl --context production -n shop top pod \
  -l app=checkout-api --containers
```

The raw API response includes a timestamp and sampling window. Those fields tell you how recent the resource measurement is. If that API group is unavailable, `top` cannot substitute a scrape of Boot’s Actuator endpoint. Conversely, a healthy resource metrics API tells you nothing about whether Prometheus is scraping checkout.

**Key points**
- `kubectl logs` reads node-local container output through the API server and kubelet.
- `--previous` selects an earlier execution, not an earlier rotated file.
- Actuator metrics and `kubectl top` come from separate collection paths.
- `kubectl exec` starts a new process; a thread dump inspects the JVM already running.

## Debug Without Making the Incident Worse

Choose the least disruptive observation that can distinguish between your remaining explanations. If the evidence points to one replica, start there. Restarting all replicas can clear the condition while destroying the only evidence that tells you why it happened.

```mermaid
flowchart TD
    H["Need more evidence"] --> D{"What is unknown"}
    D -->|Java thread state| J["Capture a thread dump"]
    D -->|Pod network behavior| N["Use a debug container"]
    D -->|Earlier container execution| P["Read previous logs"]
    J --> C["Compare against baseline"]
    N --> C
    P --> C
```

1. **Need more evidence** means the first pass narrowed the problem, but logs and metrics do not yet distinguish the plausible causes.
2. **What is unknown** is the decision. Choose one observation that addresses the missing fact directly.
3. **Capture a thread dump** if the missing fact is Java thread state. Inspect stack frames for the actual point where checkout threads wait.
4. **Use a debug container** if the missing fact is Pod network behavior and the app image lacks diagnostic binaries. Test from the affected Pod’s network namespace.
5. **Read previous logs** if the missing evidence belongs to an earlier container execution. This is a read operation, unlike creating a debug container.
6. **Compare against baseline** means checking a healthy replica or a known-good time window. An idle executor has waiting threads too; stack location, traffic, and repeated observations are what make the difference.

If the application image has the Java 25 diagnostic tools, first identify the JVM process. PID 1 is not always Java; an entrypoint or init wrapper can occupy it. Set `JVM_PID` from the listing, then capture a dump to your workstation from a container running platform threads:

```bash
kubectl --context production -n shop exec "$POD" -c app -- jcmd -l

kubectl --context production -n shop exec "$POD" -c app -- \
  jcmd "$JVM_PID" Thread.print -l > checkout-threads.txt
```

Here, `>` is handled by your local shell. If there is no `jcmd`, or the JVM cannot be attached to, stop and choose a supported diagnostic path rather than installing tools into the app container. For a virtual-thread application with `jcmd` available, the JVM writes the dump file inside the container. Use an approved writable location and an incident-specific filename.

```bash
kubectl --context production -n shop exec "$POD" -c app -- \
  jcmd "$JVM_PID" Thread.dump_to_file -format=json \
  /tmp/checkout-incident-1407.json

# Read the file without requiring tar from kubectl cp.
kubectl --context production -n shop exec "$POD" -c app -- \
  cat /tmp/checkout-incident-1407.json > checkout-threads.json
```

The second command requires `cat` in the image; `Thread.dump_to_file` itself does not. Check free space before collecting large diagnostics and handle dumps as restricted incident artifacts. A dump can expose implementation details and thread names. Take a second snapshot a few seconds later if the first is inconclusive, rather than running a tight loop of diagnostic commands on a loaded JVM.

For a network test, an ephemeral container is an extra container added to an existing Pod for troubleshooting. It shares the Pod’s network namespace, meaning it uses the same Pod IP and network interfaces. It does not inherit the application’s environment, filesystem mounts, HTTP client configuration, or connection pool. Set `DEBUG_IMAGE` to your organization’s approved image reference pinned by digest. The image must include both `sh` and `curl`:

```bash
kubectl --context production -n shop debug "$POD" -it \
  --image="$DEBUG_IMAGE" --container=net-check -- sh
```

Inside that container, run a bounded request to an internal health route known to be safe for diagnostics:

```bash
curl --noproxy '*' --fail --silent --show-error --connect-timeout 2 --max-time 5 \
  http://inventory.shop.svc.cluster.local:8080/actuator/health
```

The example assumes the cluster domain is `cluster.local` and inventory serves that route on port `8080`; use the actual destination from your environment. A successful request proves that this client resolved the name and reached that endpoint at that moment. It does not prove that checkout’s client can acquire a pooled connection, negotiate its configured TLS settings, or complete the actual inventory operation.

Keep the cost of collecting evidence in the diagnosis. In a failure burst, logging a stack trace for every timeout adds CPU and output load and can create a backlog if the collector cannot keep up. Raising the root log level also brings unrelated libraries into the output and can expose request details. Change the smallest relevant logger, put a time limit on the change, and aggregate repeated events when a counter is enough.

```yaml
logging:
  level:
    root: INFO
    com.example.checkout.inventory: DEBUG # Narrow to the client under investigation.
```

This file configures the next startup; editing it does not change a running Boot process by itself. If applying it requires a rollout, collect existing evidence first. If your platform already offers an authenticated, audited way to change logger levels at runtime, prefer that for a short window and revert it explicitly.

**Key points**
- Choose an observation that separates two explanations; do not restart by reflex.
- Use `Thread.dump_to_file` when you need virtual-thread stacks.
- A debug container shares the Pod’s network, not the Java client’s state.
- Bound diagnostic work by scope, time, and output size.

## What Cluster Observability Is NOT

The most costly mistakes are usually not failures to collect data. They are conclusions that the data does not support.

```mermaid
flowchart LR
    L["Pod log read"] --> A["Recent local evidence"]
    T["CPU and memory sample"] --> B["Resource pressure clue"]
    D["Debug request"] --> C["Point in time network test"]
```

1. **Pod log read** leads to **Recent local evidence**. It tells you what the selected execution wrote to the log file still available on the node, not what every replica wrote across a rollout.
2. **CPU and memory sample** leads to **Resource pressure clue**. It can support a contention hypothesis, but low CPU does not rule out blocked requests.
3. **Debug request** leads to **Point in time network test**. It checks a particular destination from a particular client at the moment you ran it, not the original request path through the application.

### A Durable Log Archive

The wrong way to account for failures across three replicas is to read one replica and assume its output represents the Deployment. With a Deployment reference, `kubectl logs` selects one Pod by default. The selector-based read is better for immediate triage; a log backend is what you need across node failures and rollouts.

```bash
# Wrong for a Deployment-wide investigation: selects one Pod by default.
kubectl --context production -n shop logs deployment/checkout-api -c app

# Right for current replicas: keep the source attached to each line.
kubectl --context production -n shop logs -l app=checkout-api \
  -c app --since=15m --tail=200 --prefix --timestamps
```

In the log backend, retain namespace, Pod name, container name, and ideally Pod UID, the unique identity of that Pod object. Without that metadata, you can find a timeout message and still be unable to put it on the right replica’s metric timeline. Watch collector errors and lag too: no matching log in the backend can mean the event was not shipped, not that it never happened.

### An Application Health Verdict From CPU

The wrong inference is “CPU is low, so checkout is healthy.” A request waiting for a pool slot can consume little CPU while using most of its deadline. Readiness tells Kubernetes whether a Pod should receive Service traffic; it does not continuously measure the latency of every route.

Use the per-Pod checkout deadline query to locate the symptom. Then compare the affected replica’s active, idle, and waiting pool measurements with those of a healthy replica and look at inventory durations in the same window. Pool metrics depend on the client and its instrumentation. If your client does not publish them, say so in the incident notes; an absent chart is not a measured zero.

### An Unrestricted Production Shell

Permission to list Pods is not permission to read their logs, execute commands in them, or add debug containers. Those operations have distinct subresources. Verify permission for the specific operation before relying on it in your incident procedure:

```bash
kubectl --context production auth can-i get pods --subresource=log -n shop
kubectl --context production auth can-i create pods --subresource=exec -n shop
kubectl --context production auth can-i patch pods --subresource=ephemeralcontainers -n shop
```

An authorization check does not test admission rules, image availability, or node capacity. Adding an ephemeral container changes the Pod and is subject to cluster policy; the container entry cannot be removed from the existing Pod afterward. Use the approved image and incident procedure. Do not request a privileged container merely to run a network check, and do not grant write access where log access suffices.

**Key points**
- Retain and search logs outside the Pod for investigations across rollouts.
- Use request outcomes, not resource samples alone, to judge application health.
- Treat live process access and debug containers as separate, audited privileges.

## Putting It All Together

Return to checkout at 14:07. One replica’s completed requests start crossing two seconds. Its timeout logs line up with rising pool waiters. Two thread dumps show request threads repeatedly blocked at the pool’s acquisition call. That is enough to locate the immediate bottleneck. It does not tell you whether the root cause is inventory latency, a connection leak, or an undersized limit.

```mermaid
flowchart TD
    S["Checkout deadline missed"] --> I["Identify affected replica"]
    I --> E["Save logs and snapshots"]
    E --> H{"Inventory also slow"}
    H -->|Yes| U["Inspect held calls and deadlines"]
    H -->|No| P["Inspect connection ownership"]
    U --> V["Verify under real traffic"]
    P --> V
```

1. **Checkout deadline missed** is the symptom. Record when it started and which user operation exceeded its deadline.
2. **Identify affected replica** uses per-Pod request volume and latency to distinguish a single replica from a workload-wide regression.
3. **Save logs and snapshots** captures the Pod identity, recent logs, and Java thread state before an intervention changes them.
4. **Inventory also slow** asks whether inventory’s own measurements degraded in the same window. The comparison gives direction, not proof.
5. On **Yes**, **Inspect held calls and deadlines**. Measure how long checkout holds connections while waiting for inventory and whether outbound deadlines actually cap that time.
6. On **No**, **Inspect connection ownership**. Check that success, timeout, cancellation, and error paths return connections. Also check whether the affected replica talks to a different destination or observes a different network path.
7. **Verify under real traffic** means comparing request volume, the fraction missing the deadline, and pool waiters on the changed replica and its peers. A restart that clears a queue does not by itself verify a fix.

Capture a small, repeatable incident bundle. Record the Prometheus time window and label selection alongside these files. Pod and event output can contain internal metadata, so store the files in an approved location rather than attaching them to a public ticket.

```bash
kubectl --context production -n shop get pod "$POD" -o yaml \
  > checkout-pod.yml

kubectl --context production -n shop events --for "pod/$POD" \
  > checkout-events.txt

kubectl --context production -n shop logs "$POD" -c app \
  --since=30m --tail=1000 --timestamps > checkout-app.log
```

Kubernetes Events are short-lived records of observations such as scheduling failures or container restarts. They supplement the app log; they will not report why a Java client held a connection. In the handoff, separate observation from inference: “Two dumps show threads waiting for a connection” is an observation. “The client leaks connections on cancellation” is a hypothesis until you find and reproduce that code path.

If impact requires immediate mitigation, preserve what evidence you can and then follow the service’s incident procedure. Make one intentional intervention and note its time. When latency recovers, confirm that comparable traffic is flowing, pool waiting has fallen, and the new replica is not merely too idle to show the problem. That is how you tell the difference between restoring service and understanding the failure.

**Key points**
- Preserve enough evidence to reconstruct the incident after the Pod is gone.
- Keep the immediate bottleneck separate from its root cause.
- Verify recovery at comparable traffic, not just with a green readiness check.
