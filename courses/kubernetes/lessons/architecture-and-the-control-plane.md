# Architecture and the Control Plane

Your team runs a Java invoice API on a virtual machine named `vm-03`. When that machine stops responding, someone has to find another machine, start the application, and check that it can answer requests. The recovery instructions are in a runbook, but nothing reads the runbook at 3 a.m.

You move the API to a Kubernetes cluster, a group of machines managed as one system. Each machine that Kubernetes knows about is represented by a Node. Instead of choosing `vm-03`, you submit a Deployment, an object that describes how many copies of an application should run and what each copy should look like.

You ask for two copies. Each copy runs in a Pod, the unit Kubernetes places on a Node. When one Node goes offline, the cluster can eventually create a replacement Pod on another eligible Node. It does not move the original process, and it cannot create capacity that isn't there.

That raises a useful question: who accepted the request for two copies, who chose the Nodes, and who actually started Java? Those are different jobs. Knowing which component owns each one lets you tell the difference between a change that never reached the cluster, a Pod with nowhere to run, and a container that started but cannot serve requests.

**The Kubernetes control plane is the set of components that records what should run, decides where it should run, and coordinates changes to bring the cluster toward that desired state.**

## A Cluster Has Two Jobs

The first job is deciding and recording. The `kube-apiserver` exposes the Kubernetes API, the interface through which people and components read and change cluster objects. The API server uses `etcd`, a distributed key-value store, to persist resources such as Deployments and Pods. A successful write records a decision; it does not mean the corresponding work has finished.

The second job is execution. On each Node, the `kubelet` is the agent responsible for running the Pods assigned to that Node. It asks a container runtime, such as containerd, to prepare and start containers. The runtime starts the process; the API server does not run your Java application.

Between recording and execution, two more control-plane components do different work. The `kube-controller-manager` runs controllers, loops that compare the state described by API objects with the state they observe and request changes where the two differ. The `kube-scheduler` finds a suitable Node for a Pod that has not been assigned to one. Controllers decide that something needs to exist; the scheduler decides where an existing Pod can run.

```mermaid
flowchart LR
    U["kubectl"] --> A["API server"]
    A --> E["etcd"]
    C["Controllers"] <--> A
    S["Scheduler"] <--> A
    K["Kubelet"] <--> A
    K --> R["Container runtime"]
    R --> J["Java process"]
```
1. `kubectl`, the command-line client, sends the requested change to the API server. It does not connect to a worker to start the application.
2. The API server records cluster objects in `etcd` so other components can act on the accepted state even after the client disconnects.
3. Controllers read objects through the API server and submit changes through it. For the invoice API, those changes include creating objects that represent the requested copies.
4. The Scheduler reads unassigned Pods and information about Nodes through the API server. It sends the placement decision back through the same API.
5. The Kubelet learns which Pods are assigned to its Node through the API server. It reports what it observes, including Pod status, through that interface.
6. The Kubelet asks the Container runtime on its Node to prepare and start containers because it manages the Pod but does not launch the Java process itself.
7. The Container runtime starts the Java process from the container image. The application can now start listening on its configured port without involving the API server.

A Node is an execution target, not necessarily a dedicated machine. A local learning cluster can put the control plane and application Pods on the same machine. Production clusters often separate them so that a busy application does not compete directly with the components needed to repair or change the cluster.

**Key points**
- The API server accepts changes; `etcd` persists cluster state.
- Controllers decide what needs to exist; the scheduler assigns unplaced Pods to Nodes.
- The kubelet and container runtime execute the work on the chosen Node.

## Submit a Java Workload

Use a disposable cluster whose Nodes can pull from a registry you control. The example exposes `/invoices` and returns an empty JSON array. Keeping the application small makes it easier to distinguish cluster behavior from application behavior.

A container image packages the compiled application with the Java runtime needed to run it. Save this class as `src/com/example/invoice/InvoiceApi.java`. It uses the JDK's HTTP server so you can see where the application starts listening without adding a framework or build tool to the example.

```java
package com.example.invoice;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

public final class InvoiceApi {

    public static void main(String[] args) throws IOException {
        var server = HttpServer.create(new InetSocketAddress("0.0.0.0", 8080), 0);
        server.createContext("/invoices", exchange -> {
            byte[] body = "[]\n".getBytes(StandardCharsets.UTF_8);
            try {
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            } finally {
                exchange.close();
            }
        });
        server.start();
    }
}
```

Save this `Dockerfile` at the project root. The first stage compiles the class; the second stage contains the Java runtime and the compiled files. The numeric `USER` runs the application without root privileges.

```dockerfile
FROM eclipse-temurin:25-jdk AS build
WORKDIR /work
COPY src/ src/
RUN javac --release 25 --add-modules jdk.httpserver \
    -d classes src/com/example/invoice/InvoiceApi.java

FROM eclipse-temurin:25-jre
WORKDIR /app
COPY --from=build /work/classes/ /app/classes/
USER 10001:10001
ENTRYPOINT ["java", "--add-modules", "jdk.httpserver", "-cp", "/app/classes", "com.example.invoice.InvoiceApi"]
```

A YAML file that describes Kubernetes objects is called a manifest. Save this one as `invoice-api.yaml`. A label is a key-value pair attached to an object; the selector says which label identifies Pods for this Deployment. The Pod template describes each new copy. Replace `registry.example.com/course/invoice-api:1.0.0` in the file and commands with an image reference your Nodes can pull. If that registry is private, the cluster must already have a way to authenticate.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: invoice-api
spec:
  replicas: 2 # Request two copies, not two specific nodes.
  selector:
    matchLabels:
      app: invoice-api
  template:
    metadata:
      labels:
        app: invoice-api
    spec:
      containers:
        - name: invoice-api
          image: registry.example.com/course/invoice-api:1.0.0
          ports:
            - name: http
              containerPort: 8080
```

```mermaid
flowchart LR
    I["Invoice image"] --> R["Registry"]
    M["Deployment manifest"] --> A["API server"]
    A --> K["Kubelet and runtime"]
    R --> K
    K --> J["Invoice container"]
```
1. You build the Invoice image and publish it to the Registry, a server that stores and distributes images. Building it locally does not make it available to cluster Nodes.
2. You submit the Deployment manifest to the API server. It records the reference to the image, not the image contents.
3. The API server makes the assigned Pod available to the Kubelet and runtime on the chosen Node; the kubelet learns about it through the API. Controller and scheduler activity sits between submission and this step.
4. The kubelet checks the pull policy and, if a pull is needed, asks the runtime to pull the image from the Registry. The runtime downloads the image bytes directly; they do not go through the API server or the kubelet.
5. The kubelet asks the runtime to start the Invoice container. The process then runs `InvoiceApi.main` and opens port `8080`.

```bash
IMAGE=registry.example.com/course/invoice-api:1.0.0
docker build -t "$IMAGE" .
docker push "$IMAGE"

kubectl config current-context
kubectl apply -f invoice-api.yaml
kubectl get deployment invoice-api
kubectl get pods -l app=invoice-api -o wide
```

Check the current context before you apply: it identifies which cluster and credentials `kubectl` uses, and can also set a default namespace, the scope for names such as `invoice-api`. Run the examples in the same context and namespace. On the first `get pods`, you might see no Pods, Pods that have not started, or both copies already running. The successful `apply` and the first Pod startup are separate events.

Once a Pod is running, choose its name from `kubectl get pods`. Forward a local port to that specific Pod, then run `curl` in another terminal. This checks one application copy without introducing a Service, the separate Kubernetes object normally used to give a set of Pods a stable network endpoint.

```bash
kubectl port-forward pod/<pod-name> 18080:8080
```

```bash
curl --fail http://localhost:18080/invoices
```

The response body is `[]`. If the selected Pod disappears, the forwarding session ends; it does not follow the replacement. The manifest's `containerPort` names the port the process is expected to use. The Java code opens the socket, and `kubectl port-forward` creates this temporary path to it.

**Key points**
- Publish the image somewhere the Nodes can pull it before submitting the Deployment.
- A Deployment records the desired number and shape of Pods, not their placement.
- A successful `apply` means the object was created, patched, or found to need no change. It does not confirm application startup.
- Test an application response separately from checking that a Pod exists.

## Under the Hood

To understand the main path, start with `kubectl apply -f invoice-api.yaml` on a fresh cluster where the Deployment name does not exist. The client reads the file, identifies the object as an `apps/v1` Deployment, and uses its active configuration to reach the API server. By default, `kubectl apply` uses client-side apply. The client checks whether the object exists. If not, it sends a create request with the last-applied configuration annotation. If it exists, the client computes a patch using the new manifest, the live object, and the last-applied configuration if present. If there is nothing to change, it need not send a patch. The command talks to the API, not to the scheduler.

At startup, the API server sets up endpoints and storage for the resource types it serves. At request time, it authenticates the caller, checks authorization for the operation, and runs admission and validation before persisting an accepted object. Admission is the stage where cluster policy can inspect, modify, or reject an otherwise authorized change. Some policies can reject a Deployment itself; others only check Pods when a controller later tries to create them. An accepted Deployment is not proof that all of its future Pods will be admitted.

The API server stores the accepted object in `etcd` and returns a response. Kubernetes gives objects a `resourceVersion`, an opaque value clients can use to track changes. A watch is an API stream of object changes. Controllers and the scheduler use these streams to learn what changed without repeatedly asking for every object. A watch is not a callback that the API server must finish before replying to `kubectl`.

```mermaid
sequenceDiagram
    participant U as kubectl
    participant A as API server and etcd
    participant C as Controllers
    participant S as Scheduler
    participant K as Kubelet and runtime
    U->>A: Submit Deployment
    A-->>U: Return stored Deployment
    A-->>C: Watch reports Deployment
    C->>A: Create ReplicaSet
    A-->>C: Watch reports ReplicaSet
    C->>A: Create Pods
    A-->>S: Watch reports unassigned Pod
    S->>A: Bind Pod to Node
    A-->>K: Watch reports assigned Pod
    K->>A: Report Pod status
```
1. `kubectl` submits the Deployment to the API server and etcd participant. The API server is the point of entry; the client does not connect to `etcd`.
2. The API server and etcd participant returns the stored Deployment after the API server accepts and persists it. The response and the watch notifications are separate paths; `kubectl` need not receive its response before a controller sees the change.
3. The watch reports the Deployment to the Controllers participant. The Deployment controller now has work to do.
4. Controllers send a create request for a ReplicaSet, the object responsible for maintaining the number of Pods for a particular template.
5. The watch reports the ReplicaSet to the Controllers participant. A different controller, the ReplicaSet controller, handles it.
6. Controllers submit create requests for Pods. They do not send requests directly to individual Nodes.
7. The watch reports an unassigned Pod to the Scheduler, which needs to choose a Node. The diagram follows one Pod; it repeats for the other copy.
8. The Scheduler binds the Pod to a Node, meaning it asks the API server to record that assignment.
9. The watch reports the assigned Pod to the Kubelet and runtime participant. On the Node, the kubelet asks the runtime to prepare and start the containers.
10. The Kubelet and runtime participant reports Pod status through the API server. The kubelet sends that status, and it can send more than one update as startup progresses.

**From a Deployment to a Pod.** The Deployment controller does not create Java processes or count JVMs. It creates or adjusts a ReplicaSet. The ReplicaSet controller compares the number of active Pods it manages with the number requested in the ReplicaSet and creates or removes Pods as needed. Ownership is recorded on the generated objects: a Pod refers to its ReplicaSet as its owner, and that ReplicaSet refers to its Deployment. The separate ReplicaSet gives Kubernetes something it can manage independently for each version of a Pod template.

The controller processes set up their caches, watches, and work queues when they start. A shared informer, a helper from Kubernetes' `client-go` library, keeps a local cache of API objects up to date and notifies interested code about changes. A controller can enqueue an object key, such as the namespace and name of a Deployment, then have a worker read the current objects from the cache. It responds to current state, not to an instruction that says “create exactly one Pod for this event.” That distinction matters when events arrive close together, a write fails, or the worker is restarted.

These components are written in Go, and their concurrent workers run in goroutines, not in threads belonging to the Java application. The API server, controller manager, scheduler, and kubelets run as separate processes. The Deployment and ReplicaSet controllers run inside the same `kube-controller-manager` process and can share informer caches. There is no single call stack running from `kubectl apply` to `InvoiceApi.main`. A queue can back up, a component can lose its connection, and the remaining components can still do the work that doesn't depend on that step.

**From a Pod to a Node.** The scheduler starts with the plugins that make up its scheduling policy, a cache of relevant cluster state, and a queue of Pods to consider. When the scheduler takes an unassigned Pod from the queue, it checks candidate Nodes against requirements such as resource fit. It can stop searching once it has found enough feasible Nodes. It scores the feasible candidates it found if there is more than one, chooses a Node, and records the assignment through the API. If no Node fits, there is nothing to bind. The Pod can remain unassigned until a relevant change, such as more eligible capacity, gives the scheduler a reason to try again.

The scheduler chooses a Node for a Pod, not a Node for the entire Deployment. Two replicas therefore do not, by themselves, mean two Nodes. The scheduler can also account for resources already promised to Pods whose bindings are still being written. Otherwise two placement decisions made close together could both count the same capacity as free.

**From an assigned Pod to a process.** The kubelet receives the assigned Pod, queues work for it, and asks the runtime to set up the Pod's execution environment. It does this through the Container Runtime Interface, or CRI, the protocol between the kubelet and a compatible runtime. The runtime prepares the Pod sandbox, the environment shared by its containers. The kubelet checks image availability according to the pull policy and asks the runtime to pull the image if needed. It then asks the runtime to create and start the container. This Pod does not override the image's entrypoint, so starting the container launches Java, which loads `InvoiceApi` and runs `main`.

The kubelet reports the observed result as status. The Deployment and ReplicaSet controllers also report status on their own objects. Keeping `spec`, what you asked for, separate from `status`, what components observed, lets you tell whether a change is still making progress. A status value can lag, especially if a Node cannot talk to the API server. Treat it as a report from a component, not as a live query of the JVM.

### See It Yourself

In one terminal, start the watch. In a second, apply the manifest to a namespace where the Deployment does not exist yet. The timing varies, so do not expect to see every intermediate state. The `NODE` column is present throughout and shows `<none>` until an assignment is visible. A Node name confirms placement, not startup. Check container state and events to distinguish a container that is still waiting from one that started and exited.

```bash
kubectl get pods -l app=invoice-api -o wide --watch
```

Trace ownership for one observed Pod. The first command prints its ReplicaSet name; use that name in the second command to see the Deployment owner. The final command shows the assigned Node and the Pod's reported phase side by side.

```bash
kubectl get pod <pod-name> \
  -o jsonpath='{.metadata.ownerReferences[0].name}{"\n"}'
kubectl get replicaset <replicaset-name> \
  -o jsonpath='{.metadata.ownerReferences[0].name}{"\n"}'
kubectl get pod <pod-name> \
  -o jsonpath='{.spec.nodeName}{"\t"}{.status.phase}{"\n"}'
```

**Key points**
- An API write records intent; independent processes act on it through watches and queues.
- The ownership path is Deployment → ReplicaSet → Pod.
- A scheduler binding assigns a Node; a kubelet starts the containers there.
- Read `spec` and `status` together to see what was requested and what was observed.

## Diagnose the Gap Before Adding Capacity

When an invoice release stalls, ask which component last completed its part of the work. `Pending` is a Pod phase, a broad summary rather than a root cause. A Pod can be `Pending` with no Node because scheduling failed, or it can be `Pending` on an assigned Node while the runtime is still preparing it. Those two cases send you to different places.

```mermaid
flowchart TD
    D["Deployment accepted"] --> P["Pods exist?"]
    P -->|No| C["Check ReplicaSet events"]
    P -->|Yes| N["Node assigned?"]
    N -->|No| S["Check scheduling events"]
    N -->|Yes| T["Container running?"]
    T -->|No| K["Check container state and events"]
    T -->|Yes| H["Check Java HTTP response"]
```
1. Start at Deployment accepted: the API server recorded the object, which rules out a rejected initial write but says nothing yet about its Pods.
2. Ask Pods exist? If not, follow Check ReplicaSet events. Look for rejected Pod creates. If no ReplicaSet exists either, start one step earlier with the Deployment's status and events.
3. If Pods exist, ask Node assigned? If not, follow Check scheduling events. The scheduler can report why the available Nodes did not fit.
4. If a Node is assigned, ask Container running? If not, follow Check container state and events. Use waiting or termination reasons and the events on the Pod to distinguish an image pull failure from a process that started and exited.
5. If the container is running, follow Check Java HTTP response. A process can be alive but answer on the wrong port, return an error, or never finish initializing.

```bash
kubectl describe deployment invoice-api
kubectl get replicasets -l app=invoice-api
kubectl describe replicaset <replicaset-name>
kubectl describe pod <pod-name>
kubectl logs <pod-name> -c invoice-api
```

The wrong response to an unassigned Pod is to increase replicas before reading its scheduling events. The wrong response to an assigned Pod with an image pull failure is to add Nodes before checking the image reference or the Nodes' registry access. Both actions add work without addressing the failed step.

```bash
# Wrong: adds more Pods before you know why the first two are stuck.
kubectl scale deployment invoice-api --replicas=10
```

```bash
# Right: separate missing placement from failed container startup.
kubectl get pods -l app=invoice-api -o wide
kubectl describe pod <pod-name>
```

For a Java API, the capacity decision starts with resource requests, the amounts of CPU and memory the scheduler considers when fitting Pods onto Nodes. Consider this fragment for the `invoice-api` container in the Pod template. A request of `250m` is one quarter of a CPU for scheduling purposes, and `384Mi` means 384 mebibytes of memory. These values illustrate the decision, not a sizing recommendation.

```yaml
resources:
  requests:
    cpu: "250m"
    memory: "384Mi" # A placement input, not a cap on Java memory.
```

If no eligible Node has room for that request, the scheduler cannot place the Pod even if a machine looks idle at the moment. It accounts for what existing Pods requested, not their instantaneous use. Conversely, setting a memory request below what the JVM and its native allocations actually need can make placement succeed without making the workload safe under load. Use measurements to revise a request; don't just shrink it until the warning goes away.

If a Node loses contact with the control plane, the process may keep running on it. The control plane needs time to notice missing heartbeats, and Pods may tolerate the Node's unhealthy state for a period before Kubernetes removes them from its desired set of placements. A replacement is a new Pod and a new process; it is not a live transfer of the old one. Recovery still depends on another eligible Node and a working path to start the image there.

If the API server or its storage is unavailable, applications already running can often continue serving traffic. New changes, placements, and recovery actions that require API operations can stall. Load on the invoice endpoint does not automatically mean load on the API server, but creating large numbers of Pods or repeatedly listing cluster objects can add control-plane work. The normal application request path and the cluster management path have different failure modes.

**Key points**
- Check which objects exist and whether a Node is assigned before interpreting a Pod phase.
- Fix admission, placement, image, or process failures at the stage where they occur.
- Resource requests guide placement; they do not cap JVM memory.
- A working application endpoint does not prove the control plane can make changes.

## What the Control Plane Is NOT

```mermaid
flowchart TD
    A["Question about the cluster"] -->|HTTP request| R["Application network path"]
    A -->|Replica count| C["Controller reconciliation"]
    A -->|Local Java restart| K["Kubelet and runtime"]
```
1. Start with Question about the cluster: decide whether you are tracing client traffic, the number of Pods, or the life of one container.
2. Follow HTTP request to Application network path when a client needs an invoice response. API object changes and application traffic are different paths.
3. Follow Replica count to Controller reconciliation when the number of Pods has drifted. Reconciliation is the repeated work of comparing what exists with what was requested.
4. Follow Local Java restart to Kubelet and runtime when a Java process exits inside a Pod. Restarting its container on the same Node does not require a fresh placement decision.

### Not a Proxy for Every HTTP Request

The API server is the front door for Kubernetes operations, not for ordinary invoice requests. The `port-forward` exercise is a deliberate exception: a debugging session uses the Kubernetes API to open a connection to a Pod. It is useful for testing one copy, not for serving production traffic. A slow API server and a slow invoice endpoint call for different investigations.

### Not a Synchronous Start Command

`kubectl apply` does not wait for the JVM to start. If a script needs to wait for the Deployment to finish updating, give it a separate command with a deadline. Then test an HTTP request separately if that's what the script needs to prove.

```bash
kubectl apply -f invoice-api.yaml
kubectl rollout status deployment/invoice-api --timeout=120s
```

The second command watches Deployment progress. It can time out while the Deployment still exists and the controllers are still trying. It also cannot prove that `/invoices` works: this example has no readiness probe, a check that would tell Kubernetes whether the application is ready to receive traffic.

### Not a Supervisor That Moves JVMs

If Java exits and the Pod still belongs on the same Node, the kubelet can ask the runtime to start another container in that Pod. The scheduler does not select a new Node for each restart. If a Pod must be replaced, the ReplicaSet manages the replacement and the scheduler places it as a new Pod. Neither operation preserves the old process's heap, open connections, or in-memory work.

**Key points**
- Follow the application network path for slow or failed client requests.
- Wait for Deployment progress explicitly; verify the endpoint separately.
- A restarted container, a replacement Pod, and a fresh scheduling decision are different events.

## Putting It All Together

The invoice Deployment is a useful first lab because you can see reconciliation without simulating a Node outage. Delete one Pod owned by the Deployment's ReplicaSet and watch the cluster restore the requested count. Only do this in the disposable cluster: deleting a Pod stops that copy of the application and can interrupt requests.

```mermaid
sequenceDiagram
    participant U as kubectl
    participant A as API server
    participant C as ReplicaSet controller
    participant S as Scheduler
    participant K as Kubelet
    U->>A: Delete one Pod
    A-->>C: Watch reports deletion
    C->>A: Create replacement Pod
    A-->>S: Watch reports unassigned Pod
    S->>A: Bind replacement to Node
    A-->>K: Watch reports assigned Pod
    K->>A: Report replacement status
```
1. `kubectl` asks the API server to delete one Pod, leaving the Deployment and its desired replica count unchanged.
2. The API server watch reports the Pod's deletion state to the ReplicaSet controller. The old Pod can still be terminating when the controller reacts.
3. The ReplicaSet controller sees too few active Pods and asks the API server to create a replacement from its template.
4. The API server watch reports the unassigned Pod to the Scheduler, which considers the Nodes available at that moment.
5. The Scheduler binds the replacement to an eligible Node. It may pick the same Node; deleting a Pod does not make that Node ineligible.
6. The API server watch reports the assigned Pod to the Kubelet for that Node. The kubelet starts the containers through its runtime.
7. The Kubelet reports replacement status. At this point you can verify that a new Pod exists and test its endpoint if you need to prove it serves traffic.

Start the watch in one terminal, then list the Pods and delete one by name in another. Look for a different Pod name, not for a new Node name. You can also inspect the replacement's `metadata.uid`, the identity Kubernetes gives the new object independently of its name.

```bash
kubectl get pods -l app=invoice-api -o wide --watch
```

```bash
kubectl get pods -l app=invoice-api -o wide
kubectl delete pod <pod-name> --wait=false
kubectl get pod <replacement-pod-name> \
  -o jsonpath='{.metadata.uid}{"\t"}{.spec.nodeName}{"\n"}'
```

Keep the Deployment at two replicas for this experiment. Changing the count and deleting a Pod at the same time makes it harder to see which action caused the controller to create a new one. When you finish, remove the Deployment rather than repeatedly removing individual Pods: deleting the owner removes the instruction that keeps those copies in existence.

```bash
kubectl delete -f invoice-api.yaml
```

The practical mental model is simple: start at the object you asked Kubernetes to change and follow the next object, assignment, or status that should appear. If it is missing, investigate the component that owns that transition. That is more reliable than treating “Kubernetes didn't start my app” as one failure.

**Key points**
- Deleting a managed Pod changes observed state without changing the Deployment's desired state.
- Replacement creates a new identity and does not promise a different Node.
- Diagnose the first missing transition: accepted object, created Pod, assigned Node, or running application.
