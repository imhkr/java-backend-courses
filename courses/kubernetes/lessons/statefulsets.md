# StatefulSets

Your Java team runs a lab service that records the highest event offset each replica has seen. An offset is a number that marks a position in an event stream. Replica zero tracks partition zero, a numbered slice of the stream. Replica one tracks partition one. Each writes its checkpoint, the last offset it can resume from, to a local file.

The first deployment works until a Pod is replaced. A Pod is the Kubernetes unit that runs the application container. The replacement can have a different name, and it does not inherit the checkpoint from the old container’s writable layer. It cannot tell which partition it should resume or where its old checkpoint went.

You could give every replica its own manifest, hostname, and disk. That works for two replicas. At six, adding a replica or releasing a new image means editing several related objects without mixing up their disks.

Instead, you give Kubernetes one Pod template and one storage request template. Kubernetes names the replicas `checkpoint-0` and `checkpoint-1`. When it replaces `checkpoint-1`, it uses that name again. The replacement references replica one’s claim and mounts the volume bound to it.

**A StatefulSet is a Kubernetes workload that gives each replica a stable numbered identity, can give it its own persistent storage, and applies predictable rules for creating, updating, and removing replicas.**

## Identity Is the Contract

A StatefulSet replica has an *ordinal*, an integer that identifies its slot. With two replicas and the default starting ordinal of zero, the slots are `0` and `1`. The StatefulSet name and ordinal form the Pod name. The Pod object still has a unique ID, called a UID, that changes on replacement. The slot stays; the object does not.

A *PersistentVolumeClaim*, or PVC, is a request for storage. A *PersistentVolume*, or PV, represents the storage bound to that request. A StatefulSet can derive a separate PVC name for each slot from a claim template. As long as the claim is retained, a replacement Pod references the same claim. This is different from giving every Pod access to one shared directory.

A *headless Service* is a Service declared with `clusterIP: None`. It has no virtual IP that balances requests across replica backends. A StatefulSet uses a headless Service as its governing Service, and the cluster DNS service can publish an address for an individual Pod under that Service's name. The DNS name can stay the same while the Pod's IP changes.

```mermaid
flowchart LR
    Set["StatefulSet checkpoint"] --> Zero["Pod checkpoint-0"]
    Set --> One["Pod checkpoint-1"]
    Zero --> DiskZero["PVC data-checkpoint-0"]
    One --> DiskOne["PVC data-checkpoint-1"]
    Service["Headless Service checkpoint-peers"] --> Zero
    Service --> One
```
1. **StatefulSet checkpoint** defines two slots and creates **Pod checkpoint-0** and **Pod checkpoint-1** from the same Pod template.
2. **Pod checkpoint-0** references **PVC data-checkpoint-0** so that its files belong to slot zero rather than to one Pod object.
3. **Pod checkpoint-1** references **PVC data-checkpoint-1** for the same reason. It does not mount slot zero's storage.
4. **Headless Service checkpoint-peers** selects **Pod checkpoint-0** and **Pod checkpoint-1** so both can have DNS records under the Service's name when they are ready.

On a cluster using `cluster.local` as its DNS domain, the full name for slot one in the `workloads` namespace is `checkpoint-1.checkpoint-peers.workloads.svc.cluster.local`. Use that name when you want slot one specifically. Connecting to the Service name alone does not select a particular partition.

Use a Deployment when all replicas are interchangeable, even if the application stores data. A typical Spring Boot API that writes orders to an external PostgreSQL database does not need a stable Pod name or a disk for each API replica. A StatefulSet is useful when the identity belongs to the process you run: for example, a replica owns a particular data directory or peers address it by a stable name.

**Key points**
- The ordinal identifies a slot; the Pod UID identifies one incarnation of that slot.
- A claim template gives each slot its own storage request.
- Use a StatefulSet when callers or stored data need to distinguish replicas.

## Run a Java Checkpoint Service

The lab uses Java 25 and the JDK HTTP server so you can see exactly what is written to disk. The service handles `GET /offset` to read a checkpoint and `PUT /offset?value=42` to advance it. The example has no event consumer: you send the offsets by hand. Its `/ready` endpoint returns success only after startup has loaded or created the checkpoint. Kubernetes uses that endpoint for a *readiness probe*, a periodic check of whether a Pod can receive traffic.

Save the source as `src/main/java/com/example/checkpoint/CheckpointServer.java`. The app serializes writes within one JVM. It writes a temporary file beside the checkpoint and then asks the filesystem to replace the checkpoint atomically, so a reader sees the old file or the new file, not a half-written number. The filesystem must support the requested move; the app fails the write rather than falling back to a non-atomic replacement. This does not guarantee that an acknowledged write survives power loss.

```java
package com.example.checkpoint;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;

public final class CheckpointServer {
    private final Path checkpoint;
    private final String podName;

    public CheckpointServer(Path checkpoint, String podName) {
        this.checkpoint = checkpoint;
        this.podName = podName;
    }

    public static void main(String[] args) throws IOException {
        var checkpoint = Path.of("/var/lib/checkpoint/offset");
        var app = new CheckpointServer(checkpoint, System.getenv("POD_NAME"));
        if (Files.notExists(checkpoint)) {
            app.handleInitialCheckpoint();
        }
        app.readOffset();

        var server = HttpServer.create(new InetSocketAddress(8080), 0);
        server.createContext("/ready", exchange -> respond(exchange, 200, "ready\n"));
        server.createContext("/offset", app::handleOffset);
        server.start();
    }

    private void handleInitialCheckpoint() throws IOException {
        storeOffset(0);
    }

    private long readOffset() throws IOException {
        String storedOffset = Files.readString(checkpoint).strip();
        try {
            return Long.parseLong(storedOffset);
        } catch (NumberFormatException invalidCheckpoint) {
            throw new IOException("Invalid checkpoint: " + checkpoint, invalidCheckpoint);
        }
    }

    private synchronized long advanceOffset(long requested) throws IOException {
        long current = readOffset();
        if (requested > current) {
            storeOffset(requested);
            return requested;
        }
        return current;
    }

    private void storeOffset(long value) throws IOException {
        var pending = Files.createTempFile(checkpoint.getParent(), "offset-", ".tmp");
        try {
            Files.writeString(pending, Long.toString(value) + "\n");
            // The temporary file and checkpoint are on the same filesystem.
            Files.move(pending, checkpoint, StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING);
        } finally {
            Files.deleteIfExists(pending);
        }
    }

    private void handleOffset(HttpExchange exchange) throws IOException {
        long offset;
        try {
            switch (exchange.getRequestMethod()) {
                case "GET" -> offset = readOffset();
                case "PUT" -> {
                    String query = exchange.getRequestURI().getQuery();
                    if (query == null || !query.startsWith("value=")) {
                        respond(exchange, 400, "expected ?value=<offset>\n");
                        return;
                    }
                    long requested = Long.parseLong(query.substring("value=".length()));
                    if (requested < 0) {
                        respond(exchange, 400, "offset must be nonnegative\n");
                        return;
                    }
                    offset = advanceOffset(requested);
                }
                default -> {
                    exchange.getResponseHeaders().set("Allow", "GET, PUT");
                    respond(exchange, 405, "use GET or PUT\n");
                    return;
                }
            }
        } catch (NumberFormatException invalidNumber) {
            respond(exchange, 400, "offset must be an integer\n");
            return;
        } catch (IOException storageFailure) {
            System.err.println("Checkpoint I/O failed: " + storageFailure);
            respond(exchange, 503, "checkpoint storage unavailable\n");
            return;
        }
        respond(exchange, 200, podName + " offset=" + offset + "\n");
    }

    private static void respond(HttpExchange exchange, int status, String text)
            throws IOException {
        byte[] body = text.getBytes(StandardCharsets.UTF_8);
        try (exchange) {
            exchange.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
            exchange.sendResponseHeaders(status, body.length);
            exchange.getResponseBody().write(body);
        }
    }
}
```

Use this `Dockerfile` from the project root:

```dockerfile
FROM eclipse-temurin:25-jdk AS build
WORKDIR /src
COPY src/main/java/ .
RUN javac --release 25 --add-modules jdk.httpserver \
    -d /classes com/example/checkpoint/CheckpointServer.java

FROM eclipse-temurin:25-jre
COPY --from=build /classes /app
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["java", "--add-modules", "jdk.httpserver", "-cp", "/app", "com.example.checkpoint.CheckpointServer"]
```

Build `checkpoint:1.0.0` and make it available to every node eligible to run the Pods. For a local cluster, use that cluster's image-loading command. For a remote cluster, tag and push the image to a registry the nodes can reach and substitute its full reference in the manifest. For dynamic provisioning with this manifest, use a default *StorageClass*, which tells a storage provisioner how to create volumes for claims. Without a default StorageClass, the claims can instead bind to compatible pre-provisioned PVs that have no storage class.

```bash
docker build -t checkpoint:1.0.0 .
kubectl get storageclass
```

Save the following as `checkpoint.yaml`. The `workloads` namespace is a scope for the namespaced objects in the example. The Service selector and StatefulSet selector both match the Pod template's `app` label. The *Downward API* makes Pod fields available inside the container; here it supplies the Pod name as an environment variable, which the service returns with each offset.

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: workloads
---
apiVersion: v1
kind: Service
metadata:
  name: checkpoint-peers
  namespace: workloads
spec:
  clusterIP: None
  selector:
    app: checkpoint
  ports:
    - name: http
      port: 8080
      targetPort: http
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: checkpoint
  namespace: workloads
spec:
  serviceName: checkpoint-peers
  replicas: 2
  selector:
    matchLabels:
      app: checkpoint
  podManagementPolicy: OrderedReady
  updateStrategy:
    type: RollingUpdate
  persistentVolumeClaimRetentionPolicy:
    whenDeleted: Retain
    whenScaled: Retain
  template:
    metadata:
      labels:
        app: checkpoint
    spec:
      securityContext:
        fsGroup: 10001
      containers:
        - name: checkpoint
          image: checkpoint:1.0.0
          imagePullPolicy: IfNotPresent
          ports:
            - name: http
              containerPort: 8080
          env:
            - name: POD_NAME
              valueFrom:
                fieldRef:
                  fieldPath: metadata.name
          readinessProbe:
            httpGet:
              path: /ready
              port: http
            periodSeconds: 2
          volumeMounts:
            - name: data
              mountPath: /var/lib/checkpoint
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes:
          - ReadWriteOnce
        resources:
          requests:
            storage: 1Gi
```

The `data` mount is backed by the claim generated for the Pod's ordinal. `ReadWriteOnce` requests a volume that can be mounted read-write by one node at a time; it does not mean only one Pod on that node can write to it. With a compatible volume and driver, `fsGroup` makes the mount writable by the app's group. If startup reports a permission error, check the driver's group ownership behavior rather than switching the container to root.

```mermaid
flowchart LR
    Proc["Java process"] --> Path["Directory /var/lib/checkpoint"]
    Path --> Mount["Mount data"]
    Mount --> Claim["PVC data-checkpoint-1"]
    Claim --> Volume["Bound PV"]
```
1. **Java process** opens its checkpoint in **Directory /var/lib/checkpoint** so the write goes to the configured storage path.
2. **Directory /var/lib/checkpoint** is where Kubernetes attaches **Mount data** inside the container, so the write bypasses the container's disposable writable layer.
3. **Mount data** in this replica uses **PVC data-checkpoint-1**, the claim selected for ordinal one.
4. **PVC data-checkpoint-1** refers to **Bound PV**, the Kubernetes object representing the storage that holds the file.

The app's readiness check proves only that the process started and loaded an offset. It does not continuously test the disk, authenticate clients, or prove that a partition assignment is valid. Keep this example in a lab namespace and access it through `kubectl port-forward`, which opens a local port to a selected Pod.

**Key points**
- Match the volume mount name to the claim template name.
- Write state to the mounted path, not to the image filesystem.
- Define readiness in terms of what the next replica or client actually needs.

## Under the Hood

`kubectl apply -f checkpoint.yaml` submits the objects to the Kubernetes API server. Accepting the StatefulSet does not start a JVM. It records the desired state: two replicas, a Pod template, and a claim template. The controller derives each claim name from the claim template name, the StatefulSet name, and the ordinal. A *controller* watches actual state and takes steps to make it match the desired state. That repeated process is called *reconciliation*.

The StatefulSet controller runs in `kube-controller-manager`. It watches objects including StatefulSets and their Pods, keeps local copies in informer caches, and uses a work queue to track which StatefulSets need reconciliation. An informer is a client-side mechanism that lists and watches API objects; a work queue lets workers process keys without running a dedicated thread for every Pod. The controller reads the current objects, re-evaluates the desired slots, and makes API requests for changes that are still needed.

```mermaid
sequenceDiagram
    participant API as API server
    participant STS as StatefulSet controller
    participant SCH as Scheduler
    participant KUB as Kubelet
    participant APP as Java process
    API-->>STS: StatefulSet change observed
    STS->>API: Create claim for slot zero
    STS->>API: Create Pod for slot zero
    API-->>SCH: Unscheduled Pod observed
    SCH->>API: Bind Pod to a node
    API-->>KUB: Assigned Pod observed
    KUB->>APP: Start with volume mounted
    KUB->>APP: GET /ready
    APP-->>KUB: HTTP 200
    KUB->>API: Report Pod readiness
    API-->>STS: Ready Pod observed
    STS->>API: Create claim for slot one
    STS->>API: Create Pod for slot one
```
1. **API server** exposes the StatefulSet change in its watch stream. **StatefulSet controller** observes it and queues the workload for reconciliation.
2. **StatefulSet controller** asks **API server** to create the claim for slot zero if it is missing. The Pod will need that named claim to get its volume.
3. **StatefulSet controller** asks **API server** to create the Pod for slot zero. The Pod carries a reference to its claim and the name used for its network identity.
4. **API server** exposes the unscheduled Pod. **Scheduler** observes it and evaluates eligible nodes, including any storage constraints.
5. **Scheduler** records the Pod's node assignment through **API server** so the chosen node knows it is responsible for the Pod.
6. **API server** exposes the assigned Pod. That node's **Kubelet**, the agent that runs Pods, observes it.
7. **Kubelet** waits for the volume to be usable, mounts it, and uses the container runtime to start **Java process** with that mount in place.
8. **Kubelet** sends `GET /ready` to **Java process** to check whether startup is complete.
9. **Java process** returns HTTP `200` once it is serving requests. In this lab that means it has already read the checkpoint.
10. **Kubelet** reports Pod readiness to **API server** so other components can act on it.
11. **API server** exposes the updated Pod. **StatefulSet controller** observes that slot zero is ready and reconciles again.
12. **StatefulSet controller** asks **API server** to create the claim for slot one if it is missing.
13. **StatefulSet controller** asks **API server** to create the Pod for slot one. Scheduling, mounting, startup, and the readiness check repeat independently for that slot.

### Where the Handoffs Matter

For a new set with `OrderedReady`, the controller works up through the ordinals and waits for an earlier Pod to be running and ready before creating the next. It does not keep an API request open while waiting for the JVM. It returns from reconciliation; changes to the Pods lead to further work. If slot zero will never become ready, slot one is not going to appear just because you wait longer.

The storage path has its own asynchronous work. With the StorageClass binding mode `Immediate`, a claim can be provisioned and bound before the scheduler selects a node. With `WaitForFirstConsumer`, provisioning or binding waits until a Pod needs the volume, so node placement and storage location can be considered together. A claim binding is a pairing of a request and a volume; it is not a mount. The kubelet still needs the storage to be available on the chosen node before it can start the container with it.

The controller also keeps Pod template versions in `ControllerRevision` objects. The StatefulSet status exposes `currentRevision` and `updateRevision`. When you change the image in the Pod template, the default rolling update replaces Pods from highest to lowest ordinal, waiting for each replacement to become ready before proceeding. It replaces the Pod rather than patching the running JVM. The new Pod references the same claim by name, so the revision history describes workload configuration, not the contents of the disk.

DNS publication follows a separate path. The EndpointSlice controller translates Service membership into `EndpointSlice` objects, which hold addresses and readiness information for Service endpoints. The cluster DNS implementation uses that information to resolve the Pod name under the headless Service. By default this depends on endpoint readiness. A Pod object can therefore exist before its address is published, and a cached successful or failed lookup can outlast a change in the endpoints.

### See It Yourself

Apply the manifest after loading the image. Run each watch in a separate terminal. To catch the initial slot-zero-to-slot-one transition, make sure the `workloads` namespace exists and start the watches before applying the full manifest.

```bash
kubectl apply -f checkpoint.yaml
```

```bash
kubectl get pods -n workloads --watch
```

```bash
kubectl get pvc -n workloads --watch
```

```bash
kubectl get endpointslices -n workloads \
  -l kubernetes.io/service-name=checkpoint-peers --watch
```

In a separate terminal, inspect the storage reference Kubernetes wrote into slot one's Pod and compare the StatefulSet status with the revision objects. If the Pod is pending, `kubectl describe` shows scheduling events; describing the claim shows provisioning events.

```bash
kubectl get pod checkpoint-1 -n workloads \
  -o jsonpath='{.spec.volumes[?(@.name=="data")].persistentVolumeClaim.claimName}{"\n"}'
kubectl get controllerrevisions -n workloads
kubectl get statefulset checkpoint -n workloads \
  -o jsonpath='{.status.currentRevision}{" "}{.status.updateRevision}{"\n"}'
kubectl get endpointslices -n workloads \
  -l kubernetes.io/service-name=checkpoint-peers
kubectl describe pvc data-checkpoint-0 -n workloads
```

**Key points**
- The controller creates API objects; the scheduler assigns a node; the kubelet starts the container.
- Pod readiness feeds both ordered reconciliation and Service endpoint publication.
- A new template revision replaces Pods, not their persistent data.

## Manage Failure and Change

An ordered rollout is only as fast as its slowest replacement. When you update a two-replica set, slot one stops serving while its replacement starts. If that slot owns partition one, the ready replica in slot zero cannot serve partition one unless your application has a way to transfer ownership. A workload can therefore show one ready replica and still be unavailable for half its partition keys.

```mermaid
flowchart TD
    Change["New Pod template"] --> Replace["Replace checkpoint-1"]
    Replace --> Ready{"checkpoint-1 ready"}
    Ready -->|Yes| Next["Replace checkpoint-0"]
    Ready -->|No| Wait["Keep checkpoint-0 unchanged"]
```
1. **New Pod template** changes the desired revision. The controller starts with **Replace checkpoint-1**, the highest ordinal in this two-replica set.
2. **Replace checkpoint-1** removes the old Pod and creates its replacement with the same claim. **checkpoint-1 ready** is the check that gates further progress.
3. On the **Yes** branch, **Replace checkpoint-0** advances the update to the remaining ordinal using the same readiness rule.
4. On the **No** branch, **Keep checkpoint-0 unchanged** preserves the working lower ordinal. It does not make that Pod serve slot one's partition.

### Break a Startup Dependency, Not the Probe

Suppose you add a check that slot zero must see slot one before it reports ready. With `OrderedReady`, slot one cannot be created until slot zero reports ready. Changing DNS publication alone cannot fix a Pod that does not yet exist. The better design is to let slot zero start and become ready based on its local ability to serve, then discover peers separately—if local service really is safe without peers.

If the real application cannot serve until enough peers have started, decide that at design time. For a **new** set, `Parallel` allows the Pods to start without the ordinal readiness gate used for ordered creation. Keep `RollingUpdate` if you still want the normal highest-to-lowest rolling update; `Parallel` is not a directive to roll every replica at once. For peer discovery before readiness, use a separate governing Service with `publishNotReadyAddresses: true`. Keep normal client traffic on a different Service so clients are not sent to initializing replicas.

```yaml
# Wrong for a new cluster whose first replica needs later peers to start.
spec:
  podManagementPolicy: OrderedReady
```

```yaml
# Use in the full StatefulSet manifest at creation for that peer dependency.
spec:
  podManagementPolicy: Parallel
```

```yaml
# Use on the governing Service only if peers must discover unready replicas.
spec:
  clusterIP: None
  publishNotReadyAddresses: true
```

### Treat Scaling as a Data Decision

Scaling this set from two replicas to one removes `checkpoint-1` first. With `whenScaled: Retain`, its claim remains. Scaling back to two uses that claim again, so the old checkpoint returns. That is useful after a temporary reduction and dangerous if partition one was reassigned to unrelated work. Coordinate data ownership, catch-up work, and client routing before scaling. Do not attach CPU-based autoscaling to ordinal-owned data just because adding replicas is easy to express.

`whenDeleted: Retain` preserves generated claims when the StatefulSet is deleted. That is not the same as a PV's *reclaim policy*, which determines what happens to backing storage after its claim is deleted. An operator can still delete a retained claim; a `Delete` reclaim policy can then remove its volume. Preserve claims deliberately and keep independent backups with a tested restore path.

### Recover Without Creating Two Writers

If an update stalls, revert the Pod template to a known-good version. With ordered rolling updates, reverting alone can leave the controller stuck waiting for the broken Pod to become ready. After confirming the desired template is restored, delete the failed Pod normally so it can be recreated from that template. This does not undo any file-format change already written to the volume.

```bash
# After restoring the known-good image in checkpoint.yaml:
kubectl apply -f checkpoint.yaml
kubectl describe pod checkpoint-1 -n workloads
# If checkpoint-1 is still the stuck Pod, delete it normally.
kubectl delete pod checkpoint-1 -n workloads
kubectl rollout status statefulset/checkpoint -n workloads --timeout=120s
```

Do not force-delete a stateful Pod on an unreachable node as a shortcut to recovery. Force deletion removes the API object without waiting for confirmation that the old process stopped. A replacement can take the same name while the old process is still running. Use *fencing*, a mechanism that prevents the old process or node from accessing the contested resource, before bringing up a replacement when you cannot establish that the old writer has stopped.

**Key points**
- An ordered update limits simultaneous changes, not the number of affected client requests.
- Readiness must not depend on a peer that the creation policy prevents from starting.
- Claim retention is not a backup, and a template rollback is not a data rollback.
- Establish that the old writer is stopped or fenced before replacing it after an uncertain failure.

## What a StatefulSet Is NOT

```mermaid
flowchart TD
    Set["StatefulSet"] --> Identity["Slot names and claim references"]
    Identity --> Copy["Data copies need replication"]
    Identity --> Owner["One active writer needs coordination"]
    Identity --> Balance["Even traffic needs a routing design"]
```
1. **StatefulSet** supplies **Slot names and claim references** so a replacement can find the same role and storage request.
2. **Data copies need replication**: a claim reference does not send bytes to another replica's disk.
3. **One active writer needs coordination**: a stable slot name does not grant an exclusive right to update a business record or lead a cluster.
4. **Even traffic needs a routing design**: stable addresses tell clients where replicas are, not how to distribute requests or which replica owns a key.

### Not a Replication Protocol

Writing `42` to slot one's disk does not write `42` to slot zero's disk. Replication is the copying of data between participants under rules that define when copies become visible and what happens when one participant fails. If you deploy a database with a StatefulSet, the database or a separate system must configure and operate replication. Setting `replicas: 3` on the workload only requests three Pods.

### Not a Leader Election Mechanism

*Leader election* is how participants agree which process should take a coordinating role. Ordinal zero is a convenient address for a known slot; it is not proof of leadership. If the process cannot reach slot zero, that alone does not make slot one safe to promote. Use the stateful system's own coordination and fencing rules instead of inferring authority from a hostname.

### Not a Load Balancer for Partitioned Work

The headless Service helps clients discover addresses. It does not inspect an offset request and decide which partition should receive it. A client sending a request for partition one must find the current owner of partition one. Even for requests that can go to any replica, a client can keep a connection open or cache a DNS answer and continue sending traffic to one address. Choose a routing design that matches how requests can actually be served.

**Key points**
- Pod replicas are not replicas of the data.
- An ordinal names a slot; it does not confer leadership or write authority.
- Discovery gives clients addresses; routing determines where each request belongs.

## Putting It All Together

Prove the contract by replacing only `checkpoint-1`. Port-forward to that Pod by name and read its current offset before sending the PUT. Use `42` only if it is greater than the current offset; otherwise substitute a greater test value in both commands below. If the offset cannot be advanced, use a fresh lab claim. Verify that the PUT reports the chosen value before deleting the Pod, then check that the replacement has a new UID and returns that value.

```mermaid
flowchart LR
    Write["Advance checkpoint-1 to the test offset"] --> Delete["Delete checkpoint-1"]
    Delete --> Recreate["New checkpoint-1 with new UID"]
    Recreate --> Remount["Mount the volume bound to data-checkpoint-1"]
    Remount --> Read["Read the test offset from checkpoint-1"]
```
1. **Advance checkpoint-1 to the test offset** writes a value strictly greater than the one already stored on slot one's volume.
2. **Delete checkpoint-1** removes that Pod normally while leaving the desired replica count and claim unchanged.
3. **New checkpoint-1 with new UID** is the controller's replacement for the missing slot.
4. **Mount the volume bound to data-checkpoint-1** gives the replacement access to the existing checkpoint before Java starts.
5. **Read the test offset from checkpoint-1** uses a fresh port-forward to confirm that the replacement returns the value written before deletion.

Wait for the initial rollout, then run the port-forward in one terminal:

```bash
kubectl rollout status statefulset/checkpoint -n workloads --timeout=120s
kubectl port-forward -n workloads pod/checkpoint-1 18081:8080
```

In another terminal, write the offset, capture the original UID, and replace the Pod:

```bash
curl --fail --silent --show-error \
  -X PUT 'http://localhost:18081/offset?value=42'

old_uid="$(kubectl get pod checkpoint-1 -n workloads \
  -o jsonpath='{.metadata.uid}')"

kubectl delete pod checkpoint-1 -n workloads --timeout=120s
kubectl wait --for=create pod/checkpoint-1 -n workloads --timeout=120s
kubectl wait --for=condition=Ready pod/checkpoint-1 \
  -n workloads --timeout=120s

new_uid="$(kubectl get pod checkpoint-1 -n workloads \
  -o jsonpath='{.metadata.uid}')"
test "$old_uid" != "$new_uid"
```

The first port-forward targets the original Pod and does not follow its replacement. Run it again, then assert that the replacement returns the expected value. This is a test of normal Pod replacement, not of disk failure or permanent node loss.

```bash
kubectl port-forward -n workloads pod/checkpoint-1 18081:8080
```

```bash
test "$(curl --fail --silent --show-error \
  http://localhost:18081/offset)" = 'checkpoint-1 offset=42'
```

When you finish, delete the StatefulSet and Service if you want to keep the claims for another run. Do not delete the entire namespace to demonstrate claim retention: namespace deletion also removes its PVCs. Before removing a claim for good, inspect the bound PV's reclaim policy so you know whether that action also removes the storage.

```bash
kubectl delete statefulset/checkpoint service/checkpoint-peers -n workloads
kubectl get pvc -n workloads
```

**Key points**
- Test both halves of replacement: the Pod UID changes and the stored value survives.
- Use an ordinal-specific address when verifying ordinal-specific data.
- Choose StatefulSets for stable identity and storage, then design replication, recovery, and routing separately.
