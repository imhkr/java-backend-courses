# Troubleshooting CrashLoopBackOff and Friends

The catalog API has served `us-east-1` all morning. You deploy a change that moves its configuration directory. The old copy still answers requests, but the new Pod, Kubernetes’s unit for running one or more containers on a node, shows `CrashLoopBackOff`. The rollout stops making progress.

You delete the failing Pod. Its ReplicaSet creates another Pod from the same template. The new Pod has a different name, but it fails for the same reason.

This time you ask for the logs from the previous container attempt. Java reports that `/etc/catalog/region` does not exist. Kubernetes mounted the configuration successfully, just under `/etc/catalog-old`. The process was gone before it could open its HTTP port.

You restore the mount path in the Deployment template. The rollout completes, and `/region` returns `us-east-1`. The useful clue was not how many times the container restarted. It was what happened on the last attempt before Kubernetes started waiting.

**CrashLoopBackOff is a container waiting reason that means the kubelet, the agent on the Pod’s node, is deferring a restart because the restart backoff delay has not elapsed.**

## Start With the Container

The first question is not “What fixes `CrashLoopBackOff`?” It is “Which container failed, and what is the last thing we know it did?” A Pod can contain the application, a helper that runs alongside it, and an *init container* that performs setup before the application starts. A single `STATUS` column cannot tell you which code ran.

```mermaid
flowchart TD
    P["Get the Pod"] --> C["Choose the container"]
    C --> W["Read current state"]
    W --> T["Identify the termination record for the attempt"]
    W --> E["Read Pod events"]
    T -->|Current terminated instance| L["Fetch logs without --previous"]
    T -->|Previous terminated instance| B["Fetch logs with --previous"]
```

1. **Get the Pod** in the affected namespace, the named scope that contains it. Record its name and node so you do not mix evidence from different copies.
2. **Choose the container** by name. Look at init containers as well as application containers if setup has not completed.
3. **Read current state** for that container. A waiting reason tells you what it is waiting for, not necessarily what caused the wait.
4. **Identify the termination record for the attempt.** Use `state.terminated` for the current terminated instance or `lastState.terminated` for the previous one. Note the exit code, reason, and finish time when they are present.
5. **Read Pod events** in parallel. Events are short records of actions and problems, such as a failed mount or a probe that caused the kubelet to stop the container.
6. **Fetch logs for that attempt** by naming the container. Use `--previous` for the previous instance, not for the current terminated instance.

The examples use `labctl`, a shell function pinned to the disposable cluster and namespace used in the next section. In an incident, make the equivalent choices explicitly rather than trusting your terminal’s default context.

```bash
labctl() {
  kubectl --context kind-crashlab --namespace crash-lab "$@"
}

labctl get pods -l app=catalog -o wide
failing_pod='replace-with-the-failing-pod-name'

labctl get pod "$failing_pod" -o yaml
labctl describe pod "$failing_pod"
labctl logs "$failing_pod" -c catalog --previous --timestamps
```

In the Pod YAML, find the matching entry under `status.containerStatuses` or `status.initContainerStatuses`. During a restart delay, `state.waiting.reason` can say `CrashLoopBackOff`, while `lastState.terminated` describes the earlier exit. `restartCount` tells you that attempts have accumulated, but it is not a count across replacement Pods. `lastState` is one record, not a restart history.

`kubectl get pods` shows a human-oriented `STATUS` column. The Pod’s API field `status.phase` is a coarser summary; it can say `Running` even while an individual container is waiting between restarts. For an incident note or script, name the field you actually checked. “The `catalog` container is waiting with reason `CrashLoopBackOff`” is more precise than “the Pod is in the crash phase.”

Capture previous logs before deleting or replacing anything. Another attempt can supersede the logs you meant to collect, and old logs may no longer be available on the node. An empty result does not establish that Java never ran. Use the termination record and events to decide what to check next.

**Key points**
- Read the named container’s state, not only the Pod’s `STATUS` column.
- A waiting reason explains the delay; termination records and logs explain the attempt.
- Capture evidence before changing the workload or deleting a Pod.

## Reproduce a Java Startup Failure

Build a small Java 25 API that needs one file before it can serve traffic. A ConfigMap is a Kubernetes object that holds non-secret configuration. Mounting it as a volume makes its keys available as files. Here the key `region` becomes a file named `region` inside the mounted directory.

```mermaid
flowchart LR
    C["ConfigMap key region"] --> M["Mount directory"]
    M --> R["Java reads expected path"]
    R -->|Matched| H["HTTP starts"]
    R -->|Mismatched| X["Java exits"]
```

1. **ConfigMap key region** supplies the file contents, `us-east-1`.
2. **Mount directory** controls where the file appears inside the container. The file is named `region` in either directory.
3. **Java reads expected path** before starting HTTP. A successful mount is not enough if the application reads a different directory.
4. On the **Matched** branch, **HTTP starts** and the application can answer its readiness check.
5. On the **Mismatched** branch, **Java exits** with a file-not-found exception. No HTTP listener starts on that attempt.

Save the following as `CatalogApi.java`. The JDK HTTP server keeps this exercise focused on process startup rather than framework setup. `/readyz` answers the readiness check that decides whether this copy can serve traffic. `/livez` is available for a local health check, and `/region` lets you verify the actual configuration.

```java
package com.example.catalog;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

public final class CatalogApi {

    public static void main(String[] args) throws IOException {
        Path regionFile = Path.of("/etc/catalog/region");
        String region = Files.readString(regionFile).strip(); // Read before opening HTTP.
        if (region.isEmpty()) {
            throw new IllegalStateException("Catalog region is empty: " + regionFile);
        }

        HttpServer server = HttpServer.create(new InetSocketAddress(8080), 0);
        server.createContext("/readyz", exchange -> respond(exchange, "ready\n"));
        server.createContext("/livez", exchange -> respond(exchange, "live\n"));
        server.createContext("/region", exchange -> respond(exchange, region + "\n"));
        server.start();
        System.out.println("Catalog API listening on port 8080");
    }

    private static void respond(HttpExchange exchange, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        try {
            exchange.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
        } finally {
            exchange.close();
        }
    }
}
```

Use this `Dockerfile`. The executable form of `ENTRYPOINT` runs Java directly rather than putting a wrapper shell between the runtime and the process whose exit you are investigating.

```dockerfile
FROM eclipse-temurin:25-jdk
WORKDIR /app
COPY CatalogApi.java .
RUN mkdir classes && javac --add-modules jdk.httpserver -d classes CatalogApi.java
USER 10001:10001
ENTRYPOINT ["java", "--add-modules", "jdk.httpserver", "-cp", "classes", "com.example.catalog.CatalogApi"]
```

Save the working manifest as `catalog.yml`. The rolling update settings allow one extra Pod and no planned loss of available replicas. In this exercise, that lets the old copy stay available while Kubernetes tries to bring up the new one. The node still needs enough room to run both.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: catalog-config
data:
  region: us-east-1
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: catalog
spec:
  replicas: 1
  selector:
    matchLabels:
      app: catalog
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      maxSurge: 1
  template:
    metadata:
      labels:
        app: catalog
    spec:
      containers:
        - name: catalog
          image: catalog-api:lab
          imagePullPolicy: Never
          ports:
            - name: http
              containerPort: 8080
          volumeMounts:
            - name: catalog-config
              mountPath: /etc/catalog # Right: Java reads region here.
              readOnly: true
          readinessProbe:
            httpGet:
              path: /readyz
              port: http
            periodSeconds: 2
      volumes:
        - name: catalog-config
          configMap:
            name: catalog-config
```

Use an existing disposable `kind` cluster named `crashlab`. `kind` runs Kubernetes nodes as containers; loading the image into those nodes is separate from building it on your machine. The sample uses `imagePullPolicy: Never` because the image is local. If you skip the load, you are testing a missing image rather than a Java crash.

```bash
kubectl --context kind-crashlab create namespace crash-lab
docker build -t catalog-api:lab .
kind load docker-image catalog-api:lab --name crashlab

labctl apply -f catalog.yml
labctl rollout status deployment/catalog --timeout=90s

# Wrong: the mount succeeds, but the file moves away from Java's expected path.
sed 's|mountPath: /etc/catalog|mountPath: /etc/catalog-old|' \
  catalog.yml > catalog-broken.yml
labctl apply -f catalog-broken.yml
labctl get pods -l app=catalog --watch
```

Select the new Pod and run the evidence commands from the first section. The exception to look for is `java.nio.file.NoSuchFileException: /etc/catalog/region`. There is no liveness probe in this manifest to kill the process. Readiness can report that the API is unavailable, but the uncaught exception is what ends the attempt. That distinction matters: giving the probe more time would leave the file at the wrong path.

**Key points**
- A volume can mount successfully while the application reads the wrong path.
- A known-good copy and one broken change make the failure easier to isolate.
- A readiness failure is not what restarts the container in this exercise.

## Under the Hood

The restart is a decision on the node, not a new rollout decision from the Deployment. The API server exposes the Pod specification, which is the desired configuration, and the Pod status, which is the latest reported observation. The kubelet makes the two converge on the assigned node. It asks a container runtime such as `containerd` to create and run containers through the Container Runtime Interface, or CRI.

```mermaid
sequenceDiagram
    participant API as API server
    participant K as Kubelet
    participant R as CRI runtime
    participant J as JVM
    API-->>K: Bound Pod becomes visible
    K->>R: Create and start container
    R->>J: Launch Java process
    Note over J: File read fails and Java exits
    K->>R: Read container status
    R-->>K: Return exit code and time
    K->>K: Check restart backoff
    alt Backoff is active
        K->>K: Skip the start and cache the backoff result
        Note over API,K: A separate status update can report CrashLoopBackOff
    else Start is allowed on this reconciliation
        K->>R: Create and start next attempt
    end
```

1. **API server** exposes the bound Pod to **Kubelet**. Bound means the Pod is assigned to this node. The scheduler normally makes that assignment, but setting `spec.nodeName` explicitly bypasses it. This is a Pod placement, not a placement for each container attempt.
2. **Kubelet** prepares the volume and asks **CRI runtime** to create and start the container with the declared mount, environment, and image.
3. **CRI runtime** starts the configured Java command. **JVM** begins executing `CatalogApi.main` on its main thread.
4. **JVM** reads `/etc/catalog/region`. The file is absent at that path, so the main thread throws before starting the HTTP server and the Java process exits.
5. **Kubelet** obtains container status from **CRI runtime**. This observation is separate from reading the application’s log.
6. **CRI runtime** reports the exit code and finish time. Those facts describe an ended container instance, not a destroyed Pod.
7. **Kubelet** checks restart backoff. A backoff is a delay that grows with repeated failures so the next attempt does not happen immediately.
8. If the delay is still active, **Kubelet** skips the start and caches the backoff result. A separate Pod status update can report `CrashLoopBackOff` as a container waiting reason; publishing that update is not a prerequisite for retrying.
9. On a later reconciliation, when the delay has elapsed and the start is otherwise allowed, **Kubelet** asks **CRI runtime** to create and start another instance. The Java command runs again under the same Pod.

At rollout time, the Deployment controller works through ReplicaSets, which are objects that keep the requested number of Pods for a template. The changed mount path is part of the template, so the broken version gets a different ReplicaSet. Once its Pod is assigned, the Deployment controller does not call Java and does not start a new Pod on every Java exit. The Pod retains its identity while the individual container instances receive different runtime IDs.

At run time, the kubelet serializes reconciliation for an individual Pod through its Pod worker. That worker runs inside the kubelet process, independently of the JVM. The kubelet’s `kubeGenericRuntimeManager.SyncPod` determines which containers need action. On the start path, `doBackOff` checks whether a container that has already exited may start again. When a start is allowed, the kubelet calls `CreateContainer` and then `StartContainer` on the runtime through CRI. The restart policy for the Deployment’s Pod is `Always`, so restart eligibility does not require a nonzero exit code.

The timer is local to the kubelet. Its `Backoff` data structure keeps entries in memory with a current delay and a last update time. The lookup key includes the Pod identity, the container name, and a hash derived from selected container fields, so unrelated containers do not share a penalty. The last container’s finish time is part of the check for whether the delay still applies. Under default settings the delays grow from about 10 seconds to a maximum of 5 minutes, and a run of about 10 minutes resets the backoff. Node settings and reconciliation timing can change what you observe; do not derive an exact timeline from a restart count.

That separation explains why deleting the Pod can appear to help. A replacement has a new Pod identity and does not inherit the old container’s backoff entry. It can fail quickly again, but the Deployment still supplies the same bad path. The timer has changed; the input to Java has not.

Status publication, events, and log retrieval are different paths. The kubelet publishes a snapshot of container state to the API server; it may already be stale by the time you read it. When you request `kubectl logs --previous`, the API server routes the log request to the kubelet for that Pod’s node. The kubelet serves retained output for the selected attempt. The JVM need not be running, and no shell is started inside the failed container.

### See It Yourself

Watch the broken Pod’s fields next to its previous logs. The command indexes the first application container because this lab has only one. In a multi-container Pod, inspect entries by their names instead of assuming their order.

```bash
labctl get pod "$failing_pod" --watch \
  -o 'custom-columns=PHASE:.status.phase,WAIT:.status.containerStatuses[0].state.waiting.reason,EXIT:.status.containerStatuses[0].lastState.terminated.exitCode,RESTARTS:.status.containerStatuses[0].restartCount'
```

In a second terminal, define `labctl` if needed, set `failing_pod` to the same failing Pod name, and run:

```bash
labctl logs "$failing_pod" -c catalog --previous --timestamps
labctl describe pod "$failing_pod"
```

Look for the waiting reason, an earlier nonzero exit, and a `BackOff` event. The watch may skip short-lived transitions, and events can summarize repeated occurrences. Use the exception and its timestamp to explain a particular attempt rather than expecting a complete trace from either view.

**Key points**
- The kubelet restarts containers; the Deployment and ReplicaSet controllers manage Pods.
- A restart can change the container ID without changing the Pod identity.
- Node-local backoff, published status, and retained logs describe different parts of the failure.

## Make the Fix Hold Under Load

A bad path is deterministic. Load-related restart loops are harder: a container works when you try it alone, then fails when it joins a busy rollout. Separate the three decisions Kubernetes can make from a probe, which is a periodic check against a container. Startup asks whether initialization has finished. Readiness asks whether to send traffic. Liveness asks whether restarting this process is likely to help.

```mermaid
flowchart TD
    S["Startup probe"] -->|Passes| N["Normal probes enabled"]
    S -->|Hits failure threshold| K["Restart requested"]
    N --> R["Readiness probe"]
    N --> L["Liveness probe"]
    R -->|Fails enough times| T["Mark Pod unready"]
    L -->|Hits failure threshold| K
```

1. **Startup probe** runs during initialization when configured. The other probes are held back until it passes.
2. On **Passes**, **Normal probes enabled** means the kubelet can run the configured readiness and liveness probes.
3. If startup instead **Hits failure threshold**, the kubelet reaches **Restart requested**. In this Deployment the restart policy allows another attempt.
4. **Readiness probe** checks whether this copy should handle traffic. If it **Fails** enough times, **Mark Pod unready** means the Pod is not a ready endpoint for normal Service routing. The existing container is not restarted by that decision.
5. **Liveness probe** checks for a local fault that a restart should clear. If it **Hits failure threshold**, it also reaches **Restart requested**, even if the JVM did not exit by itself.

A Service provides a stable way to reach a set of Pods. If your production readiness endpoint checks PostgreSQL because the API cannot serve useful requests without it, do not use that same check for liveness. The following fragments belong under the `catalog` container in a Pod template. This first one would convert a shared database incident into application restarts:

```yaml
livenessProbe:
  httpGet:
    path: /readyz # Wrong if readiness fails during a shared database outage.
    port: http
  periodSeconds: 5
```

Keep liveness local. Use a startup probe if the service needs a separate allowance for initialization. In the lab, `/livez` cannot answer until the required file has been read and HTTP has started. A real application that opens HTTP before initialization finishes may need a separate startup endpoint.

```yaml
startupProbe:
  httpGet:
    path: /livez # This API serves it only after local initialization.
    port: http
  periodSeconds: 2
  failureThreshold: 30
livenessProbe:
  httpGet:
    path: /livez
    port: http
  periodSeconds: 10
  failureThreshold: 3
readinessProbe:
  httpGet:
    path: /readyz
    port: http
  periodSeconds: 2
  failureThreshold: 2
```

The startup values provide roughly a minute of failed checks, not a precise wall-clock deadline. Choose the allowance from observed cold starts, including starts during a rollout with production CPU limits. Too little time can turn a slow start into a permanent loop. Too much time delays recovery when the process is alive but stuck. A startup probe will not rescue a process that already threw and exited.

A shared dependency can fail even when every JVM is healthy. Restarting all the JVMs adds cold connection pools and new connection attempts just as the dependency is having trouble. Conversely, a purely local endpoint can still time out if it shares exhausted request threads. If events show probe failures followed by the kubelet killing the container, investigate what the check used and why it timed out before relaxing thresholds or adding retries.

Memory is a different failure path. A container’s memory limit covers the process’s footprint, not just its Java heap. Thread stacks, class metadata, direct buffers, and native allocations need room too. Letting the heap grow to the entire container limit leaves nothing reserved for them.

```yaml
env:
  - name: JAVA_TOOL_OPTIONS
    value: "-Xmx512m" # Wrong: the heap ceiling uses the whole memory limit.
resources:
  limits:
    memory: 512Mi
```

```yaml
env:
  - name: JAVA_TOOL_OPTIONS
    value: "-Xmx320m" # Example: leave space for non-heap memory, then measure.
resources:
  limits:
    memory: 512Mi
```

The second value is an example, not a sizing rule. A smaller heap can increase garbage collection or move the failure into a Java `OutOfMemoryError`. Compare container memory near the failure with the limit, and test the chosen values at peak concurrency and during cold starts. A current measurement from a surviving copy cannot rule out a short-lived peak on the failed one.

In `lastState.terminated`, `OOMKilled` is stronger evidence of an operating-system memory kill than exit code `137` alone. A process forcibly killed with `SIGKILL` can also produce `137` without exhausting memory. A Java `OutOfMemoryError` in previous logs is different evidence: the JVM had a chance to report an allocation failure. A kernel kill may leave no Java exception at all.

**Key points**
- Give startup, readiness, and liveness distinct jobs.
- Before tuning probe thresholds, establish whether the kubelet or the application ended the process.
- Size and measure the whole process; an exit code alone is not a memory diagnosis.

## What CrashLoopBackOff Is NOT

Similar-looking rows can require fixes in different places. Identify the first step that failed. There is no point debugging Java if the scheduler never placed the Pod or the runtime never obtained its image.

```mermaid
flowchart TD
    E["Inspect Pod evidence"] --> P["Placement or setup failed"]
    E --> I["Init container failed"]
    E --> A["Application attempt ended"]
    E --> V["Pod was evicted"]
```

1. **Inspect Pod evidence** by comparing container states and Pod events for the same Pod.
2. **Placement or setup failed** sends you to scheduling, image pulls, or configuration setup. The application may not have been launched at all.
3. **Init container failed** sends you to the named setup container’s termination and logs, not to the application’s startup logs.
4. **Application attempt ended** sends you to the termination record and logs for that attempt, plus any event that explains why it stopped. Use `--previous` only if you want the previous instance’s logs.
5. **Pod was evicted** sends you to the Pod’s reason and node conditions. The failure belongs to the Pod, not just one container attempt.

### A Failure Before the Container Runs

`ImagePullBackOff` also describes a delay between attempts, but those attempts are to fetch an image. Look at the pull event for the exact image reference and error. A nonexistent tag and a registry authorization failure both block startup; the fixes are different. In this lab, a missing locally loaded image with `imagePullPolicy: Never` can instead report `ErrImageNeverPull`.

Likewise, a `CreateContainerConfigError` can identify a missing Secret key referenced by an environment variable. A `FailedMount` event directs you to the volume and its source. A `FailedScheduling` event directs you to placement constraints or capacity. None of these is repaired by catching an exception in `main`. Start with the event message and correct the referenced object or setting first.

```bash
labctl describe pod "$failing_pod"
labctl get pod "$failing_pod" \
  -o 'jsonpath={.spec.nodeName}{"\n"}'
```

### Which Container Failed?

`Init:CrashLoopBackOff` in the display can identify a repeatedly failing init container. An ordinary init container must finish successfully before application containers start. Inspect `status.initContainerStatuses`, then request logs for the exact init container name, such as `prepare-catalog` in a workload that has one.

```bash
init_container='prepare-catalog'
labctl logs "$failing_pod" -c "$init_container" --previous --timestamps
```

Even when the application container is the one restarting, a termination does not always mean an exception. A command that performs a migration and exits successfully can loop under `restartPolicy: Always`. If the intended workload is finite, model it as a Job, which runs work to completion, instead of padding the program with a sleep to keep a Deployment Pod alive.

### A Pod-Level Eviction

An eviction can occur when a node needs to reclaim resources, such as memory or disk space. If the Pod reports `Evicted`, read its status message and the node’s conditions and events. A controller may create a replacement Pod elsewhere, but the evicted Pod is not waiting to restart its application container in place. Increasing one container’s memory limit does not resolve a node that is short on disk.

```bash
node_name="$(labctl get pod "$failing_pod" -o 'jsonpath={.spec.nodeName}')"
if [ -n "$node_name" ]; then
  labctl describe node "$node_name"
fi
```

A permissions error on the node command means you need someone with node read access. Preserve the Pod evidence and pass along the node name and time of the eviction. Do not substitute a guess about the JVM for missing node evidence.

**Key points**
- Image, configuration, mount, and scheduling failures can precede any Java execution.
- An init failure calls for init container logs; a clean exit can also loop in a Deployment.
- Eviction is a Pod-level outcome and calls for node evidence.

## Putting It All Together

For the catalog rollout, the evidence is specific: the new Pod was assigned to a node, the volume mounted, and Java started. The previous attempt failed before HTTP came up. The ConfigMap contains `region`; the bad template mounts it in a directory Java does not read. That is enough to choose the smallest repair and explain why it works.

```mermaid
flowchart LR
    S["Save evidence"] --> F["Restore the declared path"]
    F --> R["Wait for the rollout"]
    R --> V["Verify readiness and response"]
    V --> P["Prevent a repeat"]
```

1. **Save evidence** by recording the failing Pod, container name, last termination, and previous exception before the Pod disappears.
2. **Restore the declared path** in the Deployment template so the file appears at `/etc/catalog/region`.
3. **Wait for the rollout** to finish. Reapplying the previously working template can reuse its ReplicaSet; recovery does not require manually deleting the broken Pod.
4. **Verify readiness and response** by checking the resulting Pod and requesting `/region`. Readiness alone would not catch a valid file containing the wrong region.
5. **Prevent a repeat** by testing the built image with its intended mount and checking the configured value in the response before shipping the change.

```bash
# Wrong: deleting the failed Pod would leave the broken template in place.
labctl apply -f catalog.yml # Right: restore the working mount path.
labctl rollout status deployment/catalog --timeout=90s
labctl get pods -l app=catalog -o wide
labctl port-forward deployment/catalog 18080:8080
```

While the port-forward is running, check the configured response from a second terminal:

```bash
curl --fail --silent --show-error http://localhost:18080/region
```

The response should be `us-east-1`. The rollout command’s timeout only limits how long your client waits; it does not stop or undo the rollout. If the command times out, inspect the new Pod’s evidence rather than assuming the fix did not apply. A Pod from the corrected template that cannot be scheduled presents a new failure, not proof that the old one persists.

In production, make the durable repair where the workload is declared. If a system reconciles the Deployment from Git, a live edit alone can be overwritten. A rollback can be the fastest way to restore capacity, but a known-good Pod template does not version an external ConfigMap or undo a database change. Check that the old code still has compatible inputs before switching traffic back.

Record the cause in terms someone can test: “The new template mounted `catalog-config` at `/etc/catalog-old`; Java requires `/etc/catalog/region` and exited before opening port 8080.” That diagnosis tells the next engineer what to verify. “Fixed `CrashLoopBackOff` by redeploying” does not.

**Key points**
- Fix the declared input that caused the failure, not the retry timer.
- Verify both rollout completion and a response that exercises the corrected configuration.
- Test the packaged image and its deployment inputs together.
