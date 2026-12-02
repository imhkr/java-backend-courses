# Pods

On your laptop, the Orders API listens on port `8080`. A small Java program checks `http://127.0.0.1:8080/orders` and prints the response. You start both programs on the same machine, so the address works.

Then you package each program as a container image: the files and startup instructions needed to run it. A running instance of that image is a container. You ask Kubernetes to run the two containers on a cluster, a group of machines managed together. A machine that runs containers is called a node.

Now there’s a decision your laptop made for you: which things need to run together? If the checker lands on another node, `127.0.0.1` won’t reach Orders. Even landing on the same node isn’t enough if Kubernetes gives the two containers separate network environments.

For Orders, you want one unit that Kubernetes can place on one node. The API should open a port, and the checker should be able to call it locally. If you later want another copy of Orders, that copy should get its own address and its own port `8080`.

**A Pod is the smallest unit Kubernetes schedules onto a node: it runs one or more containers that share a network environment and can share explicitly mounted storage.**

## What Kubernetes Schedules

Scheduling means choosing a node for a Pod. You describe the containers that belong together, and Kubernetes makes one placement decision for that group. It doesn’t send the Orders container to one node and look for somewhere else to put its checker. If no node can run the whole group, the Pod waits.

```mermaid
flowchart TD
    NA["Node A"] --> PA["Orders Pod A"]
    PA --> OA["Orders container A"]
    PA --> C["Local check container"]
    NB["Node B"] --> PB["Orders Pod B"]
    PB --> OB["Orders container B"]
```

1. Node A runs Orders Pod A. The Pod is assigned to the node as one unit.
2. Orders Pod A contains Orders container A, which runs the Java API.
3. Orders Pod A also contains Local check container. It runs in the same Pod network environment, so it can reach Orders container A over `127.0.0.1`.
4. Node B runs Orders Pod B in this example. The second Pod has its own placement decision; Kubernetes does not necessarily choose a different node.
5. Orders Pod B contains Orders container B. It can also listen on port `8080` because Orders Pod A and Orders Pod B have separate Pod network environments.

Start with one container per Pod. Group containers when they need to be on the same node, need to communicate locally or share files, and should be replaced together. Here the checker is useful as a demonstration: it tests one specific copy of Orders from inside that copy’s network environment. An independent monitoring application would not belong in every Orders Pod just because it calls Orders.

The sharing has boundaries. In a normal Linux Pod, containers share an IP address and a port space, but each container starts with its own filesystem view. A directory written by Orders does not automatically appear in the checker. To share files, explicitly mount a volume, a storage location made available to containers, into both.

The design has a cost. Adding a checker to every Orders Pod means running an extra Java process for every copy of the API. Its memory and CPU needs count when sizing the workload. And if the node fails, both containers are affected. Co-location gives you locality, not redundancy.

**Key points**
- Kubernetes schedules the whole Pod onto one node.
- Containers in a normal Pod share an IP address and a port space, not a filesystem by default.
- Use multiple containers in one Pod only when they genuinely need to run together.

## Run a Java Pod

First, run Orders by itself. The example uses the JDK HTTP server so you can see exactly which process opens the port. It returns a fixed response; it isn’t meant to be a production HTTP server.

Save this as `src/main/java/com/example/pods/OrdersServer.java`:

```java
package com.example.pods;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

public final class OrdersServer {

    public static void main(String[] args) throws IOException {
        // Listen on the Pod's IPv4 interfaces, not just its loopback address.
        var address = new InetSocketAddress("0.0.0.0", 8080);
        var server = HttpServer.create(address, 0);
        server.createContext("/orders", OrdersServer::handleOrders);
        server.start();
        System.out.println("Orders listening on port 8080");
    }

    private static void handleOrders(HttpExchange exchange) throws IOException {
        try {
            if (!"/orders".equals(exchange.getRequestURI().getPath())) {
                exchange.sendResponseHeaders(404, -1);
                return;
            }

            byte[] body = "orders online\n".getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set(
                    "Content-Type", "text/plain; charset=utf-8");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
        } finally {
            exchange.close();
        }
    }
}
```

Binding means asking the operating system to associate a socket with an address and port. The address `0.0.0.0` means all local IPv4 interfaces. Inside this container that includes the Pod’s IPv4 interface as well as loopback, the interface through which programs reach their own network environment at `127.0.0.1`. Binding to `127.0.0.1` instead would let the local checker work but would not accept connections addressed to the Pod’s IPv4 address. That distinction matters even when a local test passes.

Put this `Dockerfile` at the project root:

```dockerfile
FROM eclipse-temurin:25-jdk
WORKDIR /app
COPY src/main/java/ src/main/java/
RUN javac --release 25 --add-modules jdk.httpserver -d classes src/main/java/com/example/pods/*.java
USER 10001:10001
ENTRYPOINT ["java", "--add-modules", "jdk.httpserver", "-cp", "/app/classes", "com.example.pods.OrdersServer"]
```

Use a disposable Linux Kubernetes cluster. The commands assume Docker, `kubectl`, and a `kind` cluster named `pods-lab`. `kind` runs Kubernetes nodes as Docker containers. Building an image on your workstation does not automatically give the container runtime on those nodes a copy; `kind load docker-image` supplies it for this exercise. On a different cluster, publish the image to a registry the nodes can access, refer to that image in the manifests, and use a pull policy that permits retrieving it.

```bash
kubectl config use-context kind-pods-lab
docker build -t orders-pod:1 .
kind load docker-image orders-pod:1 --name pods-lab
```

A manifest is a file describing a Kubernetes object you want to exist. In `pod.yaml`, `metadata` names and labels the object, and `spec` describes what Kubernetes should run. A label is a key-value tag you can use to select objects later.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: orders
  labels:
    app: orders
    example: single
spec:
  restartPolicy: Always
  containers:
    - name: orders
      image: orders-pod:1
      imagePullPolicy: Never # The lab preloads this exact image on the nodes.
      ports:
        - name: http
          containerPort: 8080
```

`containerPort` describes the port the application intends to use. It does not open that port, reserve it on the node, or publish it to your workstation. The Java call to `HttpServer.create` is what binds the socket. `restartPolicy: Always` tells the node to restart an exited application container while the Pod is meant to run, even if the process exits successfully. It does not ask Kubernetes to replace the Pod itself.

```bash
kubectl apply -f pod.yaml
kubectl wait --for=condition=Ready pod/orders --timeout=90s
kubectl get pod orders -o wide
kubectl logs pod/orders -c orders
kubectl port-forward --address 127.0.0.1 pod/orders 18080:8080
```

`Ready` is a condition Kubernetes reports on the Pod. With no application-level readiness check configured, the condition can become true before Java starts accepting HTTP requests. `kubectl logs` shows what the process wrote, and an HTTP request tests the listener. They answer different questions.

```mermaid
flowchart LR
    C["Workstation curl"] --> F["kubectl port-forward on 18080"]
    F --> P["Orders Pod port 8080"]
    P --> J["OrdersServer"]
```

1. Workstation curl connects to `127.0.0.1:18080` on your workstation. It does not need a network route to the Pod IP.
2. kubectl port-forward on 18080 uses a Kubernetes connection to carry traffic to Orders Pod port 8080. It targets this Pod, not any copy of Orders that might appear later.
3. Orders Pod port 8080 reaches the socket that OrdersServer opened. OrdersServer handles `/orders` and sends the response back over the same path.

While the forwarding command runs, make the request in another terminal. A successful request prints `orders online`. If you just started the Pod and the request fails, check for the startup line in the logs and try again.

```bash
curl --fail --silent --show-error http://127.0.0.1:18080/orders
```

Use port forwarding to inspect one Pod, not to give callers a permanent address. Press `Ctrl-C` in the forwarding terminal when you’re done; the Pod keeps running.

**Key points**
- The application binds the socket; `containerPort` only describes it here.
- A locally built image must be available to the runtime on the chosen node.
- `Ready` without a readiness check and a successful HTTP request are different observations.

## Under the Hood

`kubectl apply -f pod.yaml` records what you want; it does not start Java. The Kubernetes API server, scheduler, and node agent each take responsibility for a different step. They communicate changes through the API. A *watch* is a stream of object changes that lets a component react without sending a fresh read request for each event.

```mermaid
sequenceDiagram
    participant C as kubectl
    participant A as API server
    participant S as Scheduler
    participant K as Kubelet
    participant R as Runtime
    C->>A: Apply Pod
    A-->>C: Return accepted Pod
    A-->>S: Deliver unscheduled Pod
    S->>A: Bind Pod to node
    A-->>K: Deliver assigned Pod
    K->>R: RunPodSandbox
    K->>R: CreateContainer
    K->>R: StartContainer
    K->>R: Request container status
    R-->>K: Return container status
    K->>A: Update Pod status
```

1. kubectl sends the Pod to the API server. With ordinary client-side apply, it creates the object if absent or submits a patch if changes are needed on an existing object.
2. The API server returns the accepted Pod after storing it. Acceptance is not proof of placement, image availability, or a running process.
3. The API server delivers the unscheduled Pod to the Scheduler through its watch. On a live cluster, the Scheduler can observe the stored object before your terminal sees the response.
4. The Scheduler selects a node and binds the Pod to it through the API server. It does not contact the node to launch Java.
5. The API server makes the assignment visible to the Kubelet on the chosen node. The Kubelet is the node agent responsible for making assigned Pods run.
6. The Kubelet calls `RunPodSandbox` on the Runtime to set up the shared environment for the Pod’s containers.
7. The Kubelet calls `CreateContainer` on the Runtime to prepare a container from the image and the requested configuration.
8. The Kubelet calls `StartContainer` on the Runtime. The Runtime starts the configured Java process.
9. The Kubelet requests container status from the Runtime so that it can reconcile observed state with the Pod specification.
10. The Runtime returns container status to the Kubelet. This reports container state, not whether `/orders` is answering.
11. The Kubelet updates Pod status through the API server so clients such as kubectl can observe the result. Status updates continue after startup.

### From the file to a node assignment

The API server, `kube-apiserver`, authenticates the caller, checks permissions, and processes the request through validation and admission. Admission rules can change or reject an object before it is stored. In a standard control plane, the API server persists the Pod in `etcd`, the data store for Kubernetes objects. The stored object has a `metadata.uid`, an identity assigned to this particular object. Reusing the name `orders` after deleting it does not preserve that identity.

The scheduler, `kube-scheduler`, watches Pods and nodes and keeps an in-memory view for placement. For the sample Pod, `spec.nodeName` starts out unset. The scheduler filters out nodes that cannot satisfy the Pod’s constraints, ranks eligible nodes, then records a binding through the API. A resource *request* is an amount of CPU or memory declared for scheduling. The scheduler considers those declarations against what nodes can allocate; it does not open the image or measure how much memory the Orders JVM is using at that moment. A node can look quiet and still have too little unallocated capacity by that accounting.

The binding sets `spec.nodeName`. The kubelet on that node sees the assignment through the API, not from a direct scheduler call. The kubelet drives local work asynchronously through Pod workers. These workers reconcile: they compare the state the Pod asks for with the state the node observes, then take steps to close the gap. That loop is why the node can start a replacement container after a process exits without asking the scheduler to choose a node again.

### From a node assignment to a listening socket

The kubelet calls the container runtime, such as `containerd`, through the Container Runtime Interface, or CRI. CRI defines the calls for managing Pod sandboxes, containers, and images. The *sandbox* is the environment prepared for a Pod before its application containers run. Separating sandbox creation from container startup lets those containers join an existing network environment rather than setting up one per application.

On a typical Linux node, setting up the sandbox includes setting up a network namespace, the kernel’s isolated set of interfaces, routes, and sockets. The runtime works with plugins that follow the Container Network Interface, or CNI, to configure the Pod’s networking. Containers in the sandbox use that same network namespace. This is why the checker can send a request to Orders over loopback and why two servers in that namespace can collide on the same port.

For the Orders container, the kubelet ensures the image is present before asking the runtime to create the container. With `imagePullPolicy: Never`, an absent image is an error, not an instruction to fetch it. The runtime prepares the container’s filesystem from the image, applies its configuration, and starts the image entry point. In this example that entry point launches the JVM, which runs `OrdersServer.main`. Only when the Java code binds the socket and starts the server can it handle an HTTP request.

Those startup steps are not repeated on every request. Once the server is listening, the kernel delivers socket traffic to the Java process, and the process runs the handler. The API server and scheduler don’t dispatch calls to `/orders`. The kubelet keeps observing the runtime in parallel, reporting fields such as the Pod IP and the states of individual containers. Its observations can lag a process exit or a network failure.

### See It Yourself

To watch startup, run `kubectl get pods --watch` in one terminal before applying `pod.yaml` in another. If `orders` already exists, watching and reapplying the same file won’t show a fresh launch; do this on a fresh run or repeat it after the deletion exercise below.

```bash
kubectl describe pod orders
kubectl get pod orders -o jsonpath='{.metadata.uid}{"\n"}{.spec.nodeName}{"\n"}{.status.podIP}{"\n"}{.status.phase}{"\n"}'
kubectl logs pod/orders -c orders
```

Read the selected fields in order: object identity, assigned node, reported Pod address, and Pod phase. A *phase* is a broad lifecycle category, such as `Pending` or `Running`. `describe` shows individual container states and any available events, which are short records of notable actions. Events can help you distinguish scheduling, image, and startup problems, but they are not a complete trace of CRI calls. Compare what the API reports with the startup line from Java and with your actual HTTP request.

**Key points**
- The API server stores the Pod, the scheduler chooses a node, and the kubelet works with the runtime to start it.
- The Pod sandbox is set up before the application containers that use it.
- A stored object, a running process, and a working endpoint are three distinct milestones.

## Where Shared Placement Hurts

To see the cost of sharing a network environment, start the same server twice in one Pod. A name in `spec.containers` identifies a container to Kubernetes; a different name does not grant another set of ports.

```mermaid
flowchart TD
    A["First server binds 8080"] --> P["Listening socket in the Pod"]
    B["Second server tries 8080"] --> E["Bind fails"]
    C["Local checker calls 127.0.0.1"] --> P
```

1. First server binds 8080 and owns the Listening socket in the Pod. “First” means whichever process reaches the bind call first, not a guarantee about the order of the manifest.
2. Second server tries 8080 and reaches Bind fails because it asks for the same IPv4 wildcard address and TCP port as the first server, in the same network namespace.
3. Local checker calls 127.0.0.1 and reaches the Listening socket in the Pod as a client. It opens an outbound connection; it does not try to listen on port `8080`.

Save the deliberately broken example as `pod-port-conflict.yaml`:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: orders-port-conflict
spec:
  restartPolicy: Always
  containers:
    - name: primary
      image: orders-pod:1
      imagePullPolicy: Never
    - name: duplicate
      image: orders-pod:1 # Wrong: the same entry point tries to bind the same port.
      imagePullPolicy: Never
```

```bash
kubectl apply -f pod-port-conflict.yaml
kubectl describe pod orders-port-conflict

# Substitute primary if that is the container that failed.
kubectl logs pod/orders-port-conflict -c duplicate --previous
```

Both containers can be created. The conflict only appears when the second JVM tries to bind its socket. Look for a `java.net.BindException` in the failed container’s logs. `--previous` requests logs from the most recent terminated instance of that container; omit it if the current instance has failed and hasn’t been restarted yet.

`Always` gives the failed container another try. If it keeps exiting, the kubelet delays later attempts. This increasing wait is called *backoff*. You may see `CrashLoopBackOff` in the `STATUS` column of `kubectl get pods`; that can describe one container’s waiting reason, not the phase of the entire Pod. The first server can still answer while the other container fails. Don’t assume that one successful HTTP response clears every failure in a multi-container Pod.

It’s tempting to fix the manifest by changing `containerPort`. That would change the declared metadata, not the Java bind call. The right fix depends on intent. If you want two independent copies of Orders, use two Pods. If you want a local checker, run a client that does not compete for the listening port. You’ll build that version at the end.

Consider failures beyond the port, too. Under load, a checker that uses CPU or memory competes for resources on the same node as the app it checks. Under node pressure, Kubernetes can evict a Pod, which means ending that Pod’s execution on the node. Keeping a helper nearby does not make it a fallback if that node goes away. And a file written only into a container’s writable filesystem is not a reliable record across container restarts. A Pod-scoped `emptyDir` volume can survive those restarts, but does not make the data survive deletion of the Pod.

**Key points**
- Two containers in a Pod can collide on the same socket even if their container names differ.
- Diagnose the failing container by name; one working container can mask another’s failure.
- Co-located containers share the consequences of losing their Pod or node.

## What a Pod Is NOT

A Pod created directly from a manifest, without a controller responsible for replacing it, is often called a *bare Pod*. A controller is a loop that compares the objects you requested with the objects that exist and acts when they differ. Container restarts and Pod replacement are separate jobs.

```mermaid
flowchart TD
    C["Container exits"] --> K["Kubelet can restart it"]
    P["Bare Pod is deleted"] --> N["No replacement is requested"]
    M["Managed Pod is deleted"] --> R["Controller requests a replacement"]
```

1. When Container exits, Kubelet can restart it if the Pod still exists and its restart policy allows it. That action creates a new container instance inside the existing Pod.
2. When Bare Pod is deleted, No replacement is requested. There is no controller maintaining a desired count for that Pod.
3. When Managed Pod is deleted, Controller requests a replacement if the workload still needs that copy. The replacement is a different Pod, with its own identity and placement.

### A Container

A one-container Pod is still a Pod containing a container. The Pod owns the node assignment and the shared environment; the container runs the program. A restart can give Orders a new process and a new container instance without giving the Pod a new UID. To tell a process restart from Pod replacement, compare the Pod UID and the restart count for the named container:

```bash
kubectl get pod orders -o jsonpath='{.metadata.uid}{"\n"}{.status.containerStatuses[?(@.name=="orders")].restartCount}{"\n"}'
```

### A Self-Replacing Workload

Deleting the bare `orders` Pod is a direct test of what `Always` does not mean. In the disposable cluster, delete the Pod and then select the labels from `pod.yaml`. There should be no matching Pod until you explicitly apply the file again.

```bash
kubectl delete pod orders --wait=true
kubectl get pods -l app=orders,example=single
kubectl apply -f pod.yaml # This manual action creates a new Pod with the same name.
```

A Deployment is a workload object that asks Kubernetes to maintain a desired number of copies. That is the usual starting point for a long-running API. For comparison, the following command requests one managed copy in this lab. The Deployment lesson covers how replacement works; here, the distinction is that something is now responsible for keeping a copy present.

```bash
kubectl create deployment orders-managed --image=orders-pod:1 --replicas=1
kubectl get pods -l app=orders-managed
```

Loss of a node does not cause Kubernetes to move an existing Pod to a different node. A workload controller can arrange for a new Pod when replacement is needed. It does not move the old JVM or preserve its memory.

### A Stable Network Address

The Pod IP tells you where to inspect a particular running instance. It is not a permanent address for Orders. A replacement can have a different IP, and an old IP can be reused. Your checker uses `127.0.0.1` because it lives in the same Pod; a client in another Pod would be calling itself if it used that address.

A Service is a Kubernetes object that gives callers a stable way to reach a changing set of Pods. Use that boundary for ordinary callers rather than copying `.status.podIP` into application configuration. The Service lesson covers how traffic reaches the selected Pods.

**Key points**
- A restarted container and a replacement Pod are different events.
- A bare Pod has no controller keeping a replacement copy present.
- Treat a Pod IP as an observation, not as application configuration.

## Putting It All Together

Give Orders a helper that checks its endpoint without trying to serve it. Save this as `src/main/java/com/example/pods/LocalOrderCheck.java`. It gives a connection attempt and a request finite time limits, logs failures, and waits before trying again. It does not assume that Orders starts first. It is an observer, not a readiness check configured in Kubernetes.

```java
package com.example.pods;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

public final class LocalOrderCheck {

    public static void main(String[] args) throws InterruptedException {
        var request = HttpRequest.newBuilder(
                        URI.create("http://127.0.0.1:8080/orders"))
                .timeout(Duration.ofSeconds(2))
                .GET()
                .build();

        try (var client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(2))
                .build()) {
            while (true) {
                try {
                    var response = client.send(
                            request, HttpResponse.BodyHandlers.ofString());
                    System.out.printf("local check HTTP %d: %s%n",
                            response.statusCode(), response.body().strip());
                } catch (IOException failure) {
                    System.err.println("local check: "
                            + failure.getClass().getSimpleName());
                }
                Thread.sleep(Duration.ofSeconds(5));
            }
        }
    }
}
```

The Dockerfile already compiles both source files. Build a new tag so the node can distinguish the image containing the checker from the first image. In `pod-with-check.yaml`, both containers use the new image, but the checker overrides its startup command. Sharing an image does not mean sharing a process.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: orders-with-check
spec:
  restartPolicy: Always
  containers:
    - name: orders
      image: orders-pod:2
      imagePullPolicy: Never
      ports:
        - name: http
          containerPort: 8080
    - name: local-check
      image: orders-pod:2
      imagePullPolicy: Never
      command: # Right: run the client instead of a second OrdersServer.
        - java
        - -cp
        - /app/classes
        - com.example.pods.LocalOrderCheck
```

```mermaid
flowchart TD
    P["Orders Pod"] --> O["Orders container"]
    P --> C["Local check container"]
    O --> L["Listener on port 8080"]
    C --> Q["GET to 127.0.0.1"]
    Q --> L
    L --> R["HTTP response"]
    R --> C
```

1. Orders Pod contains Orders container, which runs the image’s default entry point.
2. Orders Pod also contains Local check container, which runs the overridden command in the same Pod network environment.
3. Orders container opens Listener on port 8080. It is the only application in this Pod that needs that listening socket.
4. Local check container makes a GET to 127.0.0.1 on port `8080`, addressing the Pod’s own loopback interface.
5. GET to 127.0.0.1 reaches Listener on port 8080 once the server has started. Before then, the checker can log a failure and retry on its next iteration.
6. Listener on port 8080 carries the HTTP response produced by OrdersServer.
7. HTTP response reaches Local check container, which logs the status and body. Kubernetes does not use this log line to decide whether the Pod is ready.

```bash
docker build -t orders-pod:2 .
kind load docker-image orders-pod:2 --name pods-lab
kubectl apply -f pod-with-check.yaml
kubectl get pod orders-with-check -o wide
kubectl logs pod/orders-with-check -c local-check --follow
```

Look for `local check HTTP 200: orders online`. This demonstrates that the two processes can communicate using the Pod’s shared network environment without competing for a listener. It does not demonstrate that another Pod can reach Orders, that callers have a stable address, or that Kubernetes will replace this Pod if it is deleted. Those are separate guarantees to design for.

Stop following the logs with `Ctrl-C`, then remove the lab objects:

```bash
kubectl delete deployment orders-managed --ignore-not-found
kubectl delete pod orders orders-port-conflict orders-with-check --ignore-not-found
```

**Key points**
- Keep the app and a helper together only when sharing the Pod is useful to both.
- Give regular containers no dependency on startup order; handle temporary unavailability explicitly.
- Use a Pod to define what runs together, not to define how copies are maintained or how callers find them.
