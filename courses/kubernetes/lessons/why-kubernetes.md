# Why Kubernetes

Your team runs `orders-api`, a Java service that accepts orders. You build a container image, a packaged copy of the application and its runtime, and start it on one server. A container is a runnable instance of that image. You can deploy a new release and check that it answers requests before lunch.

Then the server fails. The restart rule you put on that server can restart a stopped process, but it cannot start a process on another server. Someone has to find a healthy machine, start the right image, and make sure callers can reach it. The deployment instructions work; the problem is that nobody is following them until the alert fires.

Now give that responsibility to a cluster: a group of machines managed together. Each machine that can run application workloads is called a node. You tell the cluster to keep three copies of `orders-api` running from a particular image. You do not give it a list of three machines or a script to run when one fails.

When a node disappears, the cluster can start replacements on eligible nodes with spare capacity. Callers keep using the same service address rather than learning where each replacement landed. Recovery still takes time, and a request that was already in flight can still fail. What changes is who notices the gap and who acts on it.

**Kubernetes is a system that runs containerized applications across a cluster by continually working to bring what is running into line with what you declared should run.**

## The Problem Kubernetes Solves

A shell script describes actions: start this container, then start another. A Kubernetes manifest describes an outcome: keep three copies of this application running from this image. A manifest is a file that describes Kubernetes objects, the records you ask the cluster to manage. The outcome you ask for is the *desired state*. What the cluster currently knows about the objects it manages, including copies that are not yet running or ready, is the *observed state*.

A *controller* is a program that compares those two states and acts on the difference. Repeating that process is called *reconciliation*. The controller does not need a special script for every cause of a missing copy. Its immediate question is the same whether you raised the count or a previous copy was removed: is there a gap between the count requested and the count being managed?

```mermaid
flowchart LR
    A["Desired state"] --> C["Controller"]
    B["Observed state"] --> C
    C --> D["Change needed?"]
    D -->|Yes| E["Request a change"]
    D -->|No| F["Wait for more work"]
    E --> B
```

1. **Desired state** tells the **Controller** what you asked the cluster to maintain, such as three copies of `orders-api`.
2. **Observed state** tells the **Controller** which copies the cluster currently knows about. That view can lag what is happening on a node.
3. The **Controller** asks **Change needed?** by comparing the relevant parts of the two states.
4. On **Yes**, it takes the **Request a change** branch. For example, it requests another copy; the resulting change becomes part of **Observed state** and can be checked again.
5. On **No**, it takes the **Wait for more work** branch. There is no reason to recreate healthy copies just to make another pass.

Kubernetes uses a *Pod* as its unit of placement. A Pod contains one or more containers that run together on the same node. Our Pods contain one Java container each. A *replica* is one copy of the Pod described by your application configuration. A *Deployment* is an object that describes which Pod template to use and how many replicas you want. A template is the specification for each new copy.

A *Service* is a separate object that gives callers a stable way to reach a changing set of Pods. Without it, a caller that connects directly to a particular Pod needs to discover where the replacement is. With it, the caller can use a stable Service name from inside the cluster. The Deployment is responsible for maintaining copies; the Service is responsible for making the selected copies reachable. Neither one does the other's job.

For a single machine, `docker compose` can already define and start a group of containers, and a restart policy can often handle an ordinary process exit. If your service can tolerate the machine being down, that may be enough. The distinction is not whether a tool reads YAML. It is whether something keeps supervising the outcome across machines after you close your terminal.

**Key points**
- A script runs actions; a controller keeps comparing outcomes.
- A Deployment maintains replicas of a Pod template.
- A Service gives callers a stable address as Pods come and go.

## Run One Java Service

Start with a small Spring Boot application. Its `/orders/ping` endpoint echoes `HOSTNAME`, or `local` if that variable is absent, which lets you distinguish the Pods that answer in this example. In this example, the manifest fills in `HOSTNAME` explicitly from the Pod's name, so the response doesn't depend on how the container environment sets it. The endpoint says nothing about whether a real order can be written to a database.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }

    @GetMapping("/orders/ping")
    public String ping() {
        return "orders-api from " + System.getenv().getOrDefault("HOSTNAME", "local");
    }
}
```

Place the class in `src/main/java/com/example/orders/OrdersApplication.java` in a Java 25 Maven project using Spring Boot 4.2.0 and `spring-boot-starter-webmvc`. Configure the Spring Boot Maven plugin to package an executable JAR, and set the Maven build's `finalName` to `orders-api`. This keeps the path in the Dockerfile independent of the Maven project version.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/orders-api.jar orders-api.jar
USER 10001
EXPOSE 8080
ENTRYPOINT ["java", "-jar", "orders-api.jar"]
```

The JAR contains the application and its dependencies. The image adds a Java runtime and the command that starts the process. `EXPOSE 8080` documents the port; it does not publish it from Docker or make it reachable from outside Kubernetes. Build and push the image to a *registry*, a server that stores and distributes container images. Replace `registry.example.com/training` in both the commands and the manifest with a registry and repository path you can push to and your cluster can pull from.

```bash
mvn clean package
docker build -t registry.example.com/training/orders-api:1.0.0 .
docker push registry.example.com/training/orders-api:1.0.0
```

The manifest below contains two objects. A *label* is a key-value pair attached to an object; a *selector* identifies objects by their labels. The Deployment's selector matches the labels in its Pod template. The Service uses the same label to select its backends. The matching value, not the fact that both objects happen to be named `orders-api`, makes the connection.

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
        - name: orders
          image: registry.example.com/training/orders-api:1.0.0
          env:
            - name: HOSTNAME
              valueFrom:
                fieldRef:
                  fieldPath: metadata.name
          ports:
            - name: http
              containerPort: 8080
          readinessProbe:
            httpGet:
              path: /orders/ping
              port: http
            periodSeconds: 5
---
apiVersion: v1
kind: Service
metadata:
  name: orders-api
spec:
  selector:
    app: orders-api
  ports:
    - port: 80
      targetPort: http
```

The *readiness probe* is a check Kubernetes uses to decide whether a Pod is ready to receive ordinary Service traffic. Here it sends an HTTP request to the application's port `8080`. Until the Java application answers successfully, merely having a running container isn't enough for it to be a ready backend. The Service accepts connections on port `80` and sends them to the named `http` port, which resolves to `8080` on each selected Pod.

```mermaid
flowchart LR
    A["Cluster caller"] --> B["orders-api Service :80"]
    B --> C["Ready Pod A :8080"]
    B --> D["Ready Pod B :8080"]
    B --> E["Ready Pod C :8080"]
```

1. A **Cluster caller**, an application running inside the cluster, connects to the **orders-api Service :80** in the same namespace. A namespace groups Kubernetes objects and scopes names such as `orders-api`.
2. The **orders-api Service :80** is the stable destination. The arrows show which backends can receive a connection, not three requests made for every call.
3. **Ready Pod A :8080** is one eligible backend. It receives traffic on the application's port, not the Service port.
4. **Ready Pod B :8080** is another eligible backend running the same template. The caller does not need to know its address.
5. **Ready Pod C :8080** is the third eligible backend. If it loses readiness, it stops being an eligible destination for ordinary new Service traffic once the change has propagated.

Save the manifest as `orders.yml`. With `kubectl`, the Kubernetes command-line client, configured to point at a practice cluster, apply the file and wait for the Deployment to become available. Then use port forwarding, a temporary tunnel from your machine into the cluster, to check that the app answers.

```bash
kubectl apply -f orders.yml
kubectl rollout status deployment/orders-api --timeout=120s
kubectl port-forward service/orders-api 8080:80
```

```bash
# Run in a second terminal while the tunnel is open.
curl --fail http://localhost:8080/orders/ping
```

`kubectl port-forward service/orders-api` picks a Pod for the tunnel. It is a useful endpoint check, not a way to verify how the Service distributes connections from inside the cluster. It can also stop when the chosen Pod disappears. The stable in-cluster Service address is a different path from this temporary local tunnel.

**Key points**
- Build an image the cluster can pull before applying its manifest.
- Labels and selectors connect a Service to its Pods.
- The Service port and the application port need not be the same.
- Port forwarding checks an endpoint; it does not test in-cluster traffic distribution.

## Under the Hood

What actually happens between `replicas: 3` and three Java processes? The *control plane* is the set of components that stores cluster state and makes decisions about it. Its parts communicate through the Kubernetes API, the interface for reading and changing objects. They do not take turns running inside `kubectl`, and they do not share a single stack of function calls.

On a newly set up cluster, the API server, controllers, and scheduler are already running before you submit this manifest. Each node that runs Pods has a `kubelet`, the agent responsible for making that node run its assigned Pods, and a *container runtime*, such as `containerd`, that manages container images and processes. Applying `orders.yml` gives these already-running components new records to act on; it doesn't start a new scheduler or controller for your app.

```mermaid
sequenceDiagram
    participant CLI as kubectl
    participant API as API server
    participant DEP as Deployment controller
    participant RS as ReplicaSet controller
    participant SCH as Scheduler
    participant NODE as kubelet
    participant RT as Container runtime
    participant ES as EndpointSlice controller
    CLI->>API: Apply Deployment
    Note right of API: Persist Deployment
    par Client continues applying the file
        API-->>CLI: Return Deployment response
        CLI->>API: Apply Service separately
        API-->>CLI: Return Service response
    and Workload reconciliation (one Pod shown)
        API-->>DEP: Deployment change via watch
        DEP->>API: Create ReplicaSet
        API-->>RS: ReplicaSet change via watch
        RS->>API: Create Pod
        API-->>SCH: Unassigned Pod via watch
        SCH->>API: Bind Pod to a node
        API-->>NODE: Assigned Pod via watch
        NODE->>RT: Create and start container via CRI
        Note over NODE: kubelet probes the application on the Pod port
        NODE->>API: Report Pod readiness in status
    and EndpointSlice reconciliation
        API-->>ES: Service and Pod changes via watches
        ES->>API: Reconcile EndpointSlices
    end
```

1. `kubectl` submits the Deployment and Service separately. A successful response means that object's configuration was accepted, not that a JVM started. The Deployment controller can react to the stored Deployment without waiting for the Service to be submitted.
2. The **Deployment controller** sees the Deployment through its watch and creates a ReplicaSet. The **ReplicaSet controller** sees that object through its own watch and creates Pods to fill the requested count.
3. The **Scheduler** sees an unassigned Pod, selects an eligible node, and records the binding through the **API server**. Binding does not launch a container.
4. The `kubelet` sees the assigned Pod and asks the **Container runtime** to create and start the container through the Container Runtime Interface (CRI). The `kubelet` reports status throughout startup; the diagram shows the readiness report that follows probing.
5. The **EndpointSlice controller** reconciles when relevant Service or Pod information changes. It can create a slice before any Pod is ready and record endpoints as unready. A later readiness change can update those records without repeating scheduling or startup.

Here is what those calls mean in more detail. The API server checks who is making a request and whether they are allowed to make it. After decoding, mutating admission can change or reject the object before final object validation. Validating admission can reject the resulting object, but cannot modify it. These steps happen before storage. It persists accepted state in `etcd`, the control plane's key-value database. Durable state matters because the promise to maintain three copies has to survive a controller restart. The application does not talk to `etcd`; the control-plane components work through the API.

The built-in controllers keep local views of relevant objects based on API lists and watches. A list gives a starting view; a watch keeps it up to date. Controllers use work queues to track objects that need attention, and workers take items off those queues. That separation lets a watch receive more changes while a worker handles an earlier one. A reconcile pass reads the state available to the controller and decides what to request next. A notification is a reason to recheck the object, not an instruction to execute one particular action blindly.

The scheduler checks which nodes can run each unassigned Pod that it is responsible for scheduling. A *resource request* is an amount of a resource, such as CPU or memory, that the scheduler accounts for when placing a Pod. A node can be healthy and still not have room for another Pod's requests. The scheduler filters out ineligible nodes and can score feasible candidates when it needs to choose among them. A Pod that cannot be placed is still a real object; it waits rather than causing Kubernetes to ignore placement constraints. The three copies can land on fewer than three nodes if you have not asked the scheduler to keep them apart.

On the selected node, the `kubelet` reconciles the assigned Pod with what's running locally. It talks to the runtime through the Container Runtime Interface, an API for node-level container operations. The runtime uses a local image or pulls one from the registry as required, prepares the container, and starts the image's entry point. For this image, that entry point launches a JVM running `orders-api.jar`. There is one Java process per example Pod, not a shared JVM hosting three logical copies. Spring Boot starts the HTTP server inside each of those processes; Kubernetes learns that it can receive traffic from the probe, not from a callback inside Spring Boot.

Finally, a separate part of the system turns Service and EndpointSlice records into network behavior. In clusters that use `kube-proxy` for this job, it watches those records and configures packet handling on nodes so a connection to the Service address reaches a backend. Other cluster networking implementations can provide that behavior instead. The API server is not in the path of every request to `orders-api`. It distributes the records used to set up that path.

Recovery starts at the layer that can act on the failure and repeats only the steps needed to restore the workload. If just the Java process exits, the `kubelet` can restart its container within the same Pod. If the Pod is deleted, the ReplicaSet controller can create a different Pod with a different identity. A Pod already bound to a failed node is not moved. Node failure has to be detected, and the cluster must get to the point where the lost Pod no longer counts as a replica to retain. The replacement is then scheduled, started, and checked just like the original. If none of the surviving nodes can take it, the replacement stays `Pending`: the ReplicaSet can have its requested number of Pod objects while the Deployment still has fewer than three ready replicas.

### See It Yourself

Watch the Pods in one terminal and the Deployment's progress in another while you apply the file. Then inspect the objects that connect placement to traffic.

```bash
kubectl get pods -l app=orders-api -o wide --watch
```

```bash
kubectl get deployment orders-api
kubectl get replicasets -l app=orders-api
kubectl get events --sort-by=.metadata.creationTimestamp
kubectl get endpointslices -l kubernetes.io/service-name=orders-api -o yaml
```

Look at the `NODE` column to see where the scheduler placed each Pod. Compare `STATUS` with `READY`: a `Running` Pod can still have a container that is not ready. In the EndpointSlice output, look for each endpoint's `conditions.ready` and `targetRef.name` to connect the traffic decision back to a named Pod. Event records can also show scheduling, image pulls, and container starts. You may miss short transitions if you start watching after the application is already up.

**Key points**
- The API server records intent; controllers, the scheduler, and node agents act on it asynchronously.
- The scheduler assigns Pods to nodes; the `kubelet` and runtime start their containers.
- The kubelet checks readiness after placement; EndpointSlice reconciliation runs independently as Service and Pod information changes.
- A replacement is a new Pod, not the original Pod moving to another node.

## What Fails Under Load

Kubernetes can keep trying to close a gap without being able to close it. Imagine three replicas are ready and one node fails during the busiest hour. The first question is not just whether a replacement can start. It is whether the replicas still serving traffic can handle the extra load until a replacement becomes ready.

```mermaid
flowchart TD
    A["One replica is lost"] --> B["Remaining replicas carry traffic"]
    A --> C["Replacement requested"]
    C --> D["Eligible capacity?"]
    D -->|No| E["Replacement stays pending"]
    D -->|Yes| P["Scheduler binds replacement"]
    P --> F["kubelet and runtime attempt startup"]
    F -->|Startup blocked| H["Replacement stays out of traffic"]
    F -->|Container starts| G["Readiness succeeds?"]
    G -->|No| H
    G -->|Yes| I["Replacement becomes eligible for Service traffic"]
```

1. **One replica is lost** means one copy can no longer serve. Requests already sent to it can fail.
2. **Remaining replicas carry traffic** means new connections can use the surviving ready copies as endpoint changes propagate. Those copies now have more work to do.
3. **Replacement requested** is the controller's attempt to restore the count once the lost Pod is no longer retained as a replica. This happens separately from serving the current traffic.
4. **Eligible capacity?** asks whether the scheduler can place the new Pod on any node under the current resource and placement constraints.
5. On **No**, **Replacement stays pending**. Reconciliation can continue, but it cannot create spare CPU or memory on a full cluster.
6. On **Yes**, the **Scheduler binds replacement**. The **kubelet and runtime attempt startup** on the selected node. An image pull or container startup can still fail.
7. Once the container starts, **Readiness succeeds?** asks whether the application answers its configured check successfully.
8. If startup is blocked or readiness has not succeeded, the **Replacement stays out of traffic**. Failing readiness alone does not restart the container.
9. After readiness passes and the endpoint change propagates, the **Replacement becomes eligible for Service traffic**. New connections can use it, but this does not replay failed requests.

A first mistake is to treat a running process as an open listener. To see the difference, compare these fragments under the `orders` container entry in the Deployment. The first declares the port but does not check it. With no readiness probe or other readiness condition holding the Pod back, it can enter the ready set before Spring Boot finishes starting.

```yaml
# Wrong: declaring a container port does not test it.
ports:
  - name: http
    containerPort: 8080
```

```yaml
ports:
  - name: http
    containerPort: 8080
readinessProbe: # Right: check the HTTP listener before routing normal traffic.
  httpGet:
    path: /orders/ping
    port: http
  periodSeconds: 5
```

The second fragment is right for this example, but `/orders/ping` proves only that the process can answer that request. For a real service, choose a readiness check that reflects whether this specific instance should receive traffic. If every replica marks itself unready because a shared dependency briefly times out, you can remove all Service backends at once. If slow probes time out during overload, removing replicas can push even more work onto the copies that remain. A probe needs to inform routing without making routine slowdowns worse.

A second mistake is putting the only copy of an order inside the Pod. A Java collection can make a single-process demo look correct, but different replicas then have different orders, and a process restart loses the contents of its collection. Records that must survive replacement belong in a durable system such as PostgreSQL, with application logic that handles interrupted requests. If an order is committed but the response is lost, retrying the request must not create another order. One way to prevent that is to store a client-supplied request identifier with the order and enforce its uniqueness in the database.

A third mistake is assuming replica count means fault isolation. Three Pods on one node all depend on that node. Placement rules can spread them, but those rules consume deployment flexibility: a constraint that cannot be met can leave Pods pending. Good production planning starts with what must still work after a failure, then checks that the surviving nodes have enough room for both the traffic and the replacement Pods.

**Key points**
- A replacement needs eligible capacity, a startable image, and time to become ready.
- Readiness controls traffic eligibility, not container restarts.
- Store durable orders outside replaceable Java processes.
- Size for the capacity that remains after a node fails, not just the healthy-cluster total.

## What Kubernetes Is NOT

The easiest way to decide whether to adopt Kubernetes is to separate what the application needs from what an orchestrator can provide. An *orchestrator* coordinates work across machines. It cannot replace a database, understand an application's code, or justify the cost of running a cluster by itself.

```mermaid
flowchart TD
    A["What problem are you solving?"]
    A -->|Build and test code| B["Build and delivery pipeline"]
    A -->|Understand failed requests| C["Application diagnostics"]
    A -->|Run a small service| D["Choose the simplest recovery model"]
    A -->|Maintain copies across nodes| E["Consider Kubernetes"]
```

1. **What problem are you solving?** is the starting point. Describe the failure you need to handle before choosing the platform.
2. On **Build and test code**, use a **Build and delivery pipeline** to turn source into a tested image. The cluster needs something it can run.
3. On **Understand failed requests**, use **Application diagnostics** such as logs and measurements from the Java service. Knowing that a Pod was replaced is not the same as understanding why a customer got an error.
4. On **Run a small service**, **Choose the simplest recovery model** that meets the service's needs. That might be a container on one server, or a hosted application platform.
5. On **Maintain copies across nodes**, **Consider Kubernetes** because reconciliation and placement address that problem directly. Consider the operating cost as part of the choice.

### Not a Build System

Kubernetes receives an image reference. It does not run the Java compiler, check that your tests pass, or validate that a new release preserves order behavior. Maven builds the JAR; an image build packages it; a delivery pipeline decides what version to submit. A syntactically valid Deployment can point to an image that does not exist or boots with the wrong configuration. Passing API validation is not a release test.

### Not a Guarantee That Requests Succeed

Replacing a crashed Pod helps keep future requests moving. It cannot finish a request whose process just died. Nor does a successful readiness check show that every order endpoint is healthy. Application timeouts still bound how long callers wait, safe retry rules still matter, and logs and measurements tell you whether customers are seeing errors. Three healthy Pods are useful, but you should judge success at the request boundary.

### Not the Default for Every Service

If a small internal app can be down until you restart one server, a one-machine setup can be simpler to understand and cheaper to maintain. A hosted application platform can also manage placement and replacement without giving your team a cluster to administer. Kubernetes earns its place when its common way of running workloads across machines solves a real problem for your team. Even with a managed control plane, you still own the application's configuration, capacity decisions, and response to failed deployments.

**Key points**
- Kubernetes runs images; your pipeline builds and verifies them.
- Replica recovery does not repair requests that already failed.
- Choose Kubernetes when cluster-level recovery is worth the added operating work.

## Putting It All Together

Prove reconciliation without pulling the plug on a server. In the practice cluster, delete one Pod owned by the `orders-api` Deployment while leaving `orders.yml` and the Deployment untouched. This is a test of Pod replacement, not a test of node-failure detection. Deleting a Pod gives the controller a clear API signal; losing a node does not.

```mermaid
flowchart LR
    A["Deployment asks for three"] --> B["Delete one Pod"]
    B --> C["ReplicaSet sees a shortfall"]
    C --> D["New Pod gets a new name"]
    D --> E["Readiness passes"]
    E --> F["Service has three ready backends"]
```

1. **Deployment asks for three** is the starting intent. The experiment does not change that count.
2. **Delete one Pod** removes one copy from the current set. You do not delete the Deployment or change its template.
3. **ReplicaSet sees a shortfall** means its controller finds fewer active replicas than requested and asks the API server to create another Pod.
4. **New Pod gets a new name** shows that this is another object. The scheduler can place it on the same node or another eligible one.
5. **Readiness passes** after the replacement JVM starts and answers `/orders/ping`.
6. **Service has three ready backends** again after the EndpointSlice and routing information catch up, assuming the other two copies stayed ready.

Start the Pod watch again if it isn't running. List the current Pods, choose one actual name, and replace the example argument below. Use only your practice cluster: deleting a Pod can interrupt existing requests.

```bash
kubectl get pods -l app=orders-api -o wide
kubectl delete pod REPLACE_WITH_A_POD_NAME
kubectl get deployment orders-api
kubectl get endpointslices -l kubernetes.io/service-name=orders-api -o yaml
```

In the watch, look for a different Pod name. In the final state, look for three ready replicas and an endpoint referring to the new Pod rather than the deleted one. If the replacement stays pending or fails readiness, that is useful evidence too. Inspect the Pod instead of applying the same file again: `kubectl describe pod REPLACE_WITH_THE_NEW_POD_NAME` can show which part of placement or startup needs attention.

The test gives you a practical rule for choosing Kubernetes. If all you need is a way to start a Java process, an image and a container runtime already do it. If you need something to notice that a copy is gone, choose another place to run one, and keep callers pointed at the right copies, Kubernetes gives you those parts. You still decide how much failure the service must tolerate, and you still have to verify that it does.

**Key points**
- Deleting one managed Pod tests reconciliation without changing the desired count.
- A new Pod name and restored ready endpoints show two different parts of recovery.
- Adopt Kubernetes for the ongoing work it takes over, not for the initial start command.
