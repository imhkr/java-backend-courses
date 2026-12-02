# Volumes and PersistentVolumeClaims

The Java service that generates invoices writes each PDF to `/work/invoices`. A customer can download an invoice as soon as the service finishes it. In development, the file is still there when you restart Java, so the team assumes it will survive a restart in Kubernetes too.

Then a rollout replaces the Pod, Kubernetes’ unit for running one or more containers together. The new Pod starts and accepts requests, but yesterday’s invoices are gone. The old service wrote them to the container’s writable filesystem layer, which belonged to the old container. The path was the same in both Pods. The storage underneath it was not.

The team starts by separating two kinds of files. Temporary rendering files only need to live as long as the Pod. Finished invoices must outlive it. Kubernetes can mount a volume, a source of files or storage, at a path inside a container. For temporary files, the team can use a volume that belongs to the Pod.

For finished invoices, the team creates a storage request separately from the Pod. When a replacement Pod mounts that same request, it opens the same files, even if Kubernetes places it on another machine that can access the storage. The Java code still opens ordinary files. What changes is who owns the storage and how long it lives.

**A PersistentVolumeClaim (PVC) is a namespace-scoped request for storage that Kubernetes binds to a PersistentVolume (PV), a cluster-wide representation of storage that a Pod can mount through the claim.**

## Choose a Storage Lifetime

Start with one question: what should still exist after Kubernetes deletes this Pod? A writable container layer is suitable for files you can recreate within one container’s lifetime. An `emptyDir` volume belongs to the Pod instead. It survives a container restart within that Pod, and multiple containers in the same Pod can mount it. When the Pod is removed from its node, its `emptyDir` is lost. A node is the machine on which Kubernetes runs the Pod.

A PVC has a different lifetime. A Pod names a claim in its own namespace, the scope in which names such as the claim’s must be unique. The Kubernetes control plane, which manages cluster state, binds the claim to a PV. A replacement Pod can refer to that same claim without creating fresh storage. That is the lifetime the invoice files need.

```mermaid
flowchart TD
    A["Invoice service writes a file"] --> B["Container layer"]
    A --> C["emptyDir"]
    A --> D["PVC-backed filesystem"]
    B --> E["Lost when the container is replaced"]
    C --> F["Lost when the Pod is removed"]
    D -->|Same bound claim and successful mount| G["Available to a replacement Pod"]
```
1. **Invoice service writes a file** starts with one application action. Where the path is mounted determines which storage receives the write.
2. **Container layer** belongs to one container. The file is **Lost when the container is replaced** because the replacement gets a fresh writable layer.
3. **emptyDir** belongs to one Pod. It survives replacement of a container within that Pod, but the file is **Lost when the Pod is removed**.
4. The **PVC-backed filesystem** outlives the Pod in this example. The file is **Available to a replacement Pod** if that Pod uses the same bound claim and successfully mounts the storage.

Kubernetes can bind a claim to a suitable PV that an administrator has already created. This is *static provisioning*: an administrator supplies the PV rather than having a provisioner create it in response to the claim. A suitable manually created PV can also satisfy a claim that is already pending. For a new invoice service, you will more often use *dynamic provisioning*: a claim triggers creation of the backing storage and its PV. A `StorageClass` names the provisioner and configures how it creates storage. Common settings include the backend’s parameters, when to provision, and what to do with the backing storage when the claim is deleted.

The claim also specifies an *access mode*: the way the storage must be mountable. `ReadWriteOnce` means read-write access from one node, not from one Pod. Two Pods on the same node can use the same claim. `ReadWriteMany` means multiple nodes can mount it read-write, if the backend supports it. `ReadOnlyMany` means multiple nodes can mount it read-only. `ReadWriteOncePod` is the mode to request when the claim must be mountable by only one Pod at a time; it requires a compatible Container Storage Interface (CSI) driver. CSI is the interface between Kubernetes and storage drivers. Access modes do not define how your application coordinates writes to a file.

Decide whether you need a filesystem or a raw block device. A claim with `volumeMode: Filesystem` gives the application a directory through a volume mount. A claim with `volumeMode: Block` exposes a device through `volumeDevices`; it is not a directory into which Java can write a PDF. The invoice service needs a filesystem.

A request for `10Gi` asks for at least ten gibibytes of storage. It is not a reservation for Java heap, and it does not set a write rate. Capacity, latency, and throughput are different things. A backend might offer only certain allocation sizes or deliver different throughput for different volumes, so check what the StorageClass actually provisions.

**Key points**
- Use the container layer for disposable files and `emptyDir` for files that live as long as one Pod.
- Use a PVC when a replacement Pod must reopen the same storage.
- A StorageClass describes how to provision storage; a claim asks for capacity, an access mode, and a volume mode.
- `ReadWriteOnce` requests single-node read-write access, not exclusive access for one Pod or writer. Enforcement of the node restriction depends on the volume type and driver.

## Mount the Claim in a Java Workload

Give completed invoices and temporary files different directories. This makes the persistence boundary visible in both the Java code and the Pod specification. The example runs a Java writer once when the container starts, then leaves it running so you can inspect the mounts. It is a storage demonstration, not an HTTP server or a PDF generator.

```mermaid
flowchart LR
    A["Java writer"] --> B["/work/render"]
    A --> C["/work/invoices"]
    B --> D["render emptyDir"]
    C --> E["Mounted archive filesystem"]
    F["Pod volume: invoices"] -.->|mounted at| C
    F -.->|claimName| G["PVC: invoice-archive"]
    G -.->|bound to| H["PV"]
    H -.->|represents backing storage for| E
```
1. **Java writer** uses **/work/render** for a temporary rendering file. The `render` volume is mounted there, so the file goes to **render emptyDir**, which belongs to this Pod.
2. **Java writer** writes the finished file under **/work/invoices**, on the **mounted archive filesystem**. The solid arrows show where the writes go.
3. The **Pod volume** named `invoices` references the **PVC** named `invoice-archive`, which is bound to a **PV**. The dashed arrows show relationships used to set up the mount; file bytes do not pass through the PVC or PV objects.

The writer creates a predictable scratch file and writes a small receipt to an archive file. `CREATE_NEW` refuses to replace an existing file. On a successful restart you can tell that the scratch file was rewritten but the archive file was not. For real invoices, use a complete-file publication protocol; this example only demonstrates storage lifetime.

```java
package com.example.invoices;

import java.io.IOException;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.time.Instant;

public final class InvoiceWriter {
    public static void main(String[] args) throws IOException, InterruptedException {
        Path scratch = Path.of(args[0]);
        Path archive = Path.of(args[1]);

        Files.writeString(scratch.resolve("draft.txt"), "Rendered at " + Instant.now());

        Path receipt = archive.resolve("invoice-1042.txt");
        try {
            Files.writeString(receipt, "Invoice 1042 archived at " + Instant.now(),
                    StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE);
        } catch (FileAlreadyExistsException alreadyArchived) {
            System.out.println("Keeping existing " + receipt);
        }

        Thread.currentThread().join();
    }
}
```

Save the source as `src/com/example/invoices/InvoiceWriter.java`. The `Dockerfile` compiles it with Java 25 and runs it as a non-root user, a user without the operating system’s administrator privileges. The manifest will supply the two paths as arguments.

```dockerfile
FROM eclipse-temurin:25-jdk AS build
WORKDIR /src
COPY src/ .
RUN javac -d /classes com/example/invoices/InvoiceWriter.java

FROM eclipse-temurin:25-jre
COPY --from=build /classes /app
USER 10001:10001
ENTRYPOINT ["java", "-cp", "/app", "com.example.invoices.InvoiceWriter"]
```

The manifest targets a cluster with a default StorageClass that can provision a filesystem volume for `ReadWriteOnce`. Run `kubectl get storageclass` first. If there is no suitable default, add `storageClassName` under the claim’s `spec` with the name of a class that your cluster actually provides. Omitting the field lets Kubernetes use a default class if one is available; setting `storageClassName: ""` explicitly requests a PV with no class instead.

Save the manifest as `invoice-archive.yml`. The claim and the Deployment, the object that manages replacement Pods, are separate resources. For this single-writer example, the Deployment uses `Recreate` so that a template rollout takes down old Pods before bringing up new ones. The Pod’s `fsGroup` asks Kubernetes or the driver to make supported volumes accessible to group `10001`; confirm that your particular backend honors it.

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: invoice-archive
spec:
  accessModes:
    - ReadWriteOnce
  volumeMode: Filesystem
  resources:
    requests:
      storage: 10Gi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: invoice-writer
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app: invoice-writer
  template:
    metadata:
      labels:
        app: invoice-writer
    spec:
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        runAsGroup: 10001
        fsGroup: 10001
      containers:
        - name: writer
          image: invoice-writer:1
          imagePullPolicy: IfNotPresent
          args:
            - /work/render
            - /work/invoices
          volumeMounts:
            - name: render
              mountPath: /work/render
            - name: invoices
              mountPath: /work/invoices
      volumes:
        - name: render
          emptyDir:
            sizeLimit: 256Mi
        - name: invoices
          persistentVolumeClaim:
            claimName: invoice-archive
```

Build the image with `docker build -t invoice-writer:1 .`. For a local cluster, load it into the cluster’s node image store if the cluster does not share your Docker image store. For a remote cluster, push it to a registry the nodes can read and replace `image` with that registry’s image reference. Run the commands in the same namespace. `kubectl exec` runs a command inside the selected Pod; `kubectl logs` reads what its container writes to standard output and error.

```bash
kubectl apply -f invoice-archive.yml
kubectl rollout status deployment/invoice-writer --timeout=3m
kubectl exec deployment/invoice-writer -- cat /work/invoices/invoice-1042.txt
```

This demonstration has no application readiness probe. Rollout completion does not mean the JVM has finished writing the receipt. If the read is too early, repeat it and record the complete receipt before restarting the Deployment.

```bash
kubectl rollout restart deployment/invoice-writer
kubectl rollout status deployment/invoice-writer --timeout=3m
kubectl logs deployment/invoice-writer
```

Repeat the log command if needed until the replacement reports `Keeping existing /work/invoices/invoice-1042.txt`. Then read the receipt again:

```bash
kubectl exec deployment/invoice-writer -- cat /work/invoices/invoice-1042.txt
```

Compare the archived timestamp in the receipt’s contents. It should be unchanged. The replacement Pod gets a fresh scratch directory and creates a new `draft.txt`. In a real service, use a readiness check that verifies the application can use the archive before admitting traffic.

**Key points**
- Keep scratch and finished files at distinct mount paths.
- Put the claim name under `volumes` and the filesystem path under `volumeMounts`.
- Keep a long-lived claim separate from a replaceable Pod template.
- Verify persistence by replacing the Pod and reading the original file.

## Under the Hood

Start with `claimName: invoice-archive`. That line does not name a directory or a disk. It gives Kubernetes the key for looking up the `PersistentVolumeClaim` in the Pod’s namespace. Kubernetes must resolve that claim to a PV, place the Pod on a node that can use the storage, and prepare the mount before the container starts.

For this trace, assume dynamic provisioning through a CSI driver and a `StorageClass` with `volumeBindingMode: WaitForFirstConsumer`. This mode lets placement influence where storage is created. *Topology* means the physical or logical locations in which storage is usable, such as a cloud zone. A disk created in one zone might not be attachable in another.

```mermaid
sequenceDiagram
    participant API as API server
    participant S as Scheduler
    participant P as Provisioner
    participant B as PV controller
    participant K as Kubelet
    S->>API: Watch Pod and claim
    S->>API: Record candidate node
    P->>API: Watch selected claim
    P->>API: Create PV for storage
    B->>API: Complete claim binding
    S->>API: Bind Pod to node
    K->>API: Watch assigned Pod
    K->>K: Prepare mount and start
```
1. **Scheduler** watches the **API server**, the component that exposes Kubernetes objects. It evaluates the unscheduled Pod and its claim together so placement accounts for storage as well as compute.
2. **Scheduler** records a candidate node through the **API server**. For this unbound claim with delayed dynamic provisioning, it records the selected node on the claim. The Pod is not yet bound to that node.
3. **Provisioner**, the CSI external provisioner, watches the claim through the **API server**. It uses the selected node’s topology when it asks the CSI driver to create storage.
4. **Provisioner** creates the PV object through the **API server** after the driver returns a volume identifier. The object represents the new storage; it does not hold the invoice bytes.
5. **PV controller** completes the claim binding through the **API server**. The claim now points to that PV, and the PV is reserved for that claim.
6. **Scheduler** waits for the storage binding to complete, then binds the Pod to the node through the **API server**.
7. **Kubelet**, the agent on that node, watches the **API server** for Pods assigned to it and sees the new Pod.
8. **Kubelet** arranges the mount and asks the container runtime to start the container with that mount. The arrow compresses several operations, including calls to the node-side CSI driver.

### From YAML to a Bound Claim

`kubectl apply` submits API objects, not imperative storage commands. The API server persists the claim and the Deployment as cluster state in etcd, Kubernetes’ key-value store. Workload controllers turn the Deployment into a ReplicaSet, which maintains the requested number of Pods, and then into a Pod. Kubernetes components watch for object changes and repeatedly compare the desired state with the observed state. The terminal process running `kubectl` does not need to stay alive for that work to continue.

The scheduler’s `VolumeBinding` plugin evaluates claims when it considers nodes. For a claim that is already bound, the plugin checks whether the PV is usable on the candidate node, including any PV `nodeAffinity` that restricts where the volume is accessible. For a delayed, unbound claim, it can look for a matching pre-existing PV or evaluate dynamic provisioning. It must also consider the Pod’s ordinary placement constraints. Delaying provisioning lets Kubernetes choose a place where both the Pod and its storage can run.

For the dynamic case in the diagram, the scheduler writes the `volume.kubernetes.io/selected-node` annotation on the claim. The external provisioner, usually a process running alongside a CSI controller driver, uses that signal and sends a CSI `CreateVolume` request over gRPC, a protocol for calling methods in another process. The request describes the capacity and volume capabilities, and includes topology requirements where applicable. The driver handles the storage backend call and returns an identifier. The provisioner writes that identifier into the PV’s `spec.csi.volumeHandle`.

The binding is recorded in both directions: `spec.volumeName` on the PVC and `spec.claimRef` on the PV. The reference includes the claim’s identity, not just a string naming the invoice service. The binding is one-to-one, so ten independent claims do not each take a slice of the same PV. With `Immediate` binding, provisioning or binding can happen as soon as the claim is created, before the scheduler knows where the workload can run. That works for storage accessible from any eligible node, but can cause a placement conflict with topology-limited storage.

### From a Bound Claim to a Java Write

If the driver requires attachment, the attach/detach controller arranges a `VolumeAttachment` object that records the desired attachment of a volume to a node. The CSI external attacher watches those objects and calls `ControllerPublishVolume` on the driver. Attachment makes the storage accessible to the node; it does not put files at `/work/invoices` inside the container. A driver that does not require attachment skips this part.

On the node, the kubelet’s volume manager prepares the Pod’s volumes. A CSI node driver that supports staging receives `NodeStageVolume` to prepare a node-wide mount or device. The driver then receives `NodePublishVolume` for the Pod’s target path. The kubelet passes the mounts to the container runtime through the Container Runtime Interface, the API it uses to start containers. The runtime makes the prepared filesystem visible at `/work/invoices` inside the container’s mount namespace, the process’s view of which filesystems are mounted where. If the mount fails, the kubelet retries; it does not launch the writer against a substitute directory.

Only now does the JVM run the line `Files.writeString(receipt, ...)`. The Java filesystem provider opens the path, and the operating system resolves it into the mounted filesystem. Depending on the volume, the kernel may send I/O to a local device, an attached block device, or a network filesystem. Kubernetes is not part of that per-write path. Scheduling and provisioning run in their own processes, and the main Java thread waits for its own filesystem operations. If the backend stalls, application threads can pile up waiting on I/O while the claim still says `Bound`.

On Pod removal, the kubelet tears down that Pod’s mount; node-level cleanup and detachment can follow when the volume is no longer in use there. The claim remains bound. On replacement, Kubernetes repeats placement and mount preparation as needed, not `CreateVolume`. Deletion of the claim is a different event with different consequences.

### See It Yourself

Run these commands after applying the example. To see delayed provisioning from the beginning on a scratch deployment, start the claim watch before applying the manifest, in a separate terminal. If the default class uses `Immediate` binding, the same objects are useful to inspect, but the selected-node annotation need not appear.

```bash
kubectl get storageclass
kubectl get pvc --watch
```

```bash
kubectl describe pvc invoice-archive
kubectl get pvc invoice-archive -o yaml
volume_name=$(kubectl get pvc invoice-archive -o jsonpath='{.spec.volumeName}')
kubectl get pv "$volume_name" -o yaml
kubectl describe pod -l app=invoice-writer
kubectl get volumeattachment
```

Compare the claim’s `spec.volumeName` with the PV’s `spec.claimRef`. On a delayed dynamic claim, check the selected-node annotation and compare the named node with the Pod’s placement. Look at PVC events for provisioning messages and Pod events for scheduling, attachment, and mounting failures. A CSI driver that skips attachment need not create a `VolumeAttachment`, and viewing PVs or attachments requires permission to read cluster-scoped resources.

**Key points**
- A binding is a relationship between API objects, not a successful mount.
- `WaitForFirstConsumer` lets the scheduler consider both workload placement and storage topology before provisioning.
- Attachment, mounting, and application writes are distinct operations with different failure modes.
- Java writes through the operating system; the Kubernetes API server does not carry file data.

## Handle Production Failure Modes

The first production question is usually not “did Kubernetes create a PVC?” It is “at which boundary did progress stop?” A pending claim, a Pod waiting for a mount, and a running Java process failing to write call for different investigations.

```mermaid
flowchart TD
    A["Invoice writer cannot write"] --> B{"PVC bound?"}
    B -->|No| C["Inspect PVC events and class"]
    B -->|Yes| D{"Container started?"}
    D -->|No| E["Inspect Pod events"]
    D -->|Yes| F["Inspect filesystem and app"]
```
1. **Invoice writer cannot write** is the symptom. Check **PVC bound?** first to see whether Kubernetes resolved the storage request.
2. If **PVC bound?** is no, **Inspect PVC events and class**. Check for a missing provisioner, an unsupported access mode, or delayed binding waiting on a Pod the scheduler can place.
3. If **PVC bound?** is yes, ask **Container started?** A binding says that Kubernetes found storage, not that the node has mounted it.
4. If **Container started?** is no, **Inspect Pod events**. Check for unsatisfied placement constraints, failed attachment, or failed mounting. If the events show an image pull failure instead, investigate the image rather than the claim.
5. If **Container started?** is yes, **Inspect filesystem and app**. Check permissions, remaining capacity, filesystem errors, and the Java exception before changing storage configuration.

### Avoid Overlapping Writers

The wrong default for this archive is to assume that `ReadWriteOnce` makes a rolling update exclusive. The following Deployment spec fragment allows an extra Pod while the old one remains available. That can leave an update waiting for a volume still attached to another node. If both Pods land on the same node and the mount succeeds, it can instead put two writers on the same filesystem.

```yaml
spec:
  replicas: 1
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1 # A replacement can exist before the old Pod exits.
      maxUnavailable: 0
```

For planned template updates of the example, make the interruption explicit:

```yaml
spec:
  replicas: 1
  strategy:
    type: Recreate # Old Pods are stopped before new Pods start on a rollout.
```

When changing strategy on an existing Deployment, remove the old `rollingUpdate` settings as well. `Recreate` trades availability for a simpler rollout; it is not a guarantee that only one Pod can ever access the storage. A manual Pod deletion, for example, can trigger a replacement while the old Pod is still terminating. Use `ReadWriteOncePod` if the CSI driver supports it and you need Kubernetes to enforce single-Pod access. If several application replicas must all write invoices, choose storage and an application protocol that support that explicitly.

### Budget for Full and Slow Storage

Kubernetes does not make a request for `10Gi` into free space forever. Large archives can run out of bytes; a filesystem with many small files can run out of file entries even when it still has free bytes. `emptyDir` consumes node storage by default, so other workloads and node disk pressure can cause trouble before your scratch files reach the `256Mi` limit. Check both the archive and the scratch filesystem before blaming the JVM.

```bash
kubectl exec deployment/invoice-writer -- df -h /work/invoices /work/render
kubectl exec deployment/invoice-writer -- df -i /work/invoices /work/render
kubectl logs deployment/invoice-writer
```

If the class allows expansion and the driver supports it, request more space on the PVC, not by editing the PV’s advertised capacity. For example, in `invoice-archive.yml` change the request from `10Gi` to `20Gi` and apply it. Watch the claim until the change is reflected in its reported capacity, then check the filesystem size from the container. Do not plan on shrinking a claim in place.

A slow volume can be worse than a full one: the application may still respond to cheap requests while write latency pushes invoice processing past client deadlines. Bound the number of concurrent writes and measure how long they take. For real invoice publication, write a temporary file on the archive filesystem and move it into place atomically if the filesystem supports atomic moves. A rename from `/work/render` to `/work/invoices` crosses two volumes in this manifest and cannot be treated as an atomic publication. Atomic visibility and durability after a crash are separate requirements; verify both with the chosen filesystem and backend.

### Treat Claim Deletion as a Data Operation

The PV’s *reclaim policy* controls what happens to the volume after the claim is released. With `Delete`, a supported provisioner deletes the backing storage. With `Retain`, the storage is preserved for an administrator to recover, reuse, or dispose of. Dynamically provisioned volumes take their initial reclaim policy from the StorageClass. Inspect the actual PV, rather than assuming that deleting a claim only removes a Kubernetes record.

```bash
volume_name=$(kubectl get pvc invoice-archive -o jsonpath='{.spec.volumeName}')
kubectl get pv "$volume_name" \
  -o jsonpath='{.spec.persistentVolumeReclaimPolicy}{"\n"}'
```

Do not run `kubectl delete -f invoice-archive.yml` as a routine application shutdown: that file also declares the claim. To stop the example while keeping its storage, scale `deployment/invoice-writer` to zero. In production, separating claim management from workload releases helps prevent release cleanup from deleting data.

**Key points**
- Diagnose the failing boundary: claim binding, Pod placement, mount, or application I/O.
- Choose an update strategy that matches the number of writers the storage and application can support.
- Monitor filesystem free space and write latency separately. A PVC can report allocated capacity in `status.capacity`, but the `Bound` phase does not tell you how much space is free or how long writes take.
- Read the PV’s reclaim policy before deleting a PVC.

## What PersistentVolumeClaims Are NOT

```mermaid
flowchart TD
    A["Bound PVC"] -->|Does not create| B["Independent backup"]
    A -->|Does not coordinate| C["Concurrent writers"]
    A -->|Does not guarantee| D["Cross-zone availability"]
```
1. **Bound PVC** describes an allocation for a claim. It **Does not create** an **Independent backup**, which you need to recover deleted or corrupted files.
2. **Bound PVC** **Does not coordinate** **Concurrent writers**. Mount eligibility and correct application writes are separate concerns.
3. **Bound PVC** **Does not guarantee** **Cross-zone availability**. That depends on where the backing storage can be used and how the provider replicates it.

### Not a Backup

A replacement Pod can read the same bytes, including the wrong bytes if a bug truncated yesterday’s invoices. `Retain` preserves backing storage after claim release; it does not keep historical versions. A backup is a separately recoverable copy. Decide what data you can afford to lose, take backups at that frequency, and test restoring to a new claim. If you use storage snapshots, establish whether they capture an application-consistent point in time and whether you can recover them after losing the original storage system.

### Not a Writer Lock

A writer lock is a mechanism that grants one writer exclusive access to a resource. `ReadWriteOnce` does not grant that lock. `ReadWriteMany` permits multiple node mounts but says nothing about two processes modifying the same invoice. Even `ReadWriteOncePod` does not coordinate two threads or containers inside the permitted Pod. If an invoice identifier must be unique, use an explicit invariant, such as a database uniqueness constraint or a filesystem operation that refuses to create a name that already exists. Do not assume file creation alone makes a partially written file safe for download.

### Not a Cross-Zone Recovery Plan

A Pod can be replaced faster than its data can be moved. A disk limited to one zone may keep the replacement Pod pending when that zone is unavailable. A local PV is tied to a particular node; it cannot make that node’s disk appear elsewhere when the node fails. If the service must continue through a zone outage, choose storage with that recovery property or plan to restore to a different volume. For completed invoices that only need keyed upload and download, an object store may be a better fit than a mounted filesystem. Choose the filesystem when the application or its libraries actually need filesystem semantics.

**Key points**
- Persistence preserves the current data, not its history.
- Mount modes do not serialize Java writes.
- Recovery across nodes or zones depends on the storage backend and a tested recovery plan.

## Putting It All Together

The invoice service needs two directories, not one universal storage choice. Put temporary rendering output on `emptyDir`. Mount a claim for the finished archive. Use a StorageClass that supports the required access mode and fits the cluster’s topology. Pick the rollout strategy with the writer count in mind, and keep the claim out of routine workload deletion.

```mermaid
flowchart LR
    A["Render on emptyDir"] --> B["Write to archive"]
    B --> C["Replace Pod"]
    C --> D["Mount same claim"]
    D --> E["Read original invoice"]
```
1. **Render on emptyDir** puts temporary data on the Pod’s scratch volume, where a new Pod can safely start from nothing.
2. **Write to archive** crosses the persistence boundary. The finished file goes to the filesystem mounted through `invoice-archive`.
3. **Replace Pod** discards the old scratch volume and container layer without deleting the claim.
4. **Mount same claim** makes the existing backing filesystem available to the replacement. It does not require provisioning an empty archive.
5. **Read original invoice** verifies the property the customer cares about: a previously finished invoice remains readable after a normal replacement.

Test a cold start and a replacement before calling the design done. In a test namespace, record the archive file’s contents, replace the Pod, then compare the file and the bound PV name. Repeat with your real storage class and runtime user; a local cluster can teach the lifecycle without reproducing the permission or topology rules of production. The replacement test verifies that the mount is reusable in the tested scenario. To verify recovery without the original volume, make it unavailable to the recovery drill, restore from backup to a new claim, and validate the restored files.

**Key points**
- Choose each volume according to the lifetime its files need.
- Verify both application permissions and replacement behavior on the production storage class.
- Treat Pod replacement, claim deletion, and backup restoration as three different operations.
