# Deployments and ReplicaSets

At 10:02, the Java `orders-api` stops answering. It runs in one Pod, the Kubernetes unit that holds one or more containers that run together. The node hosting that Pod has gone offline. The application image still exists, but nothing in the cluster has been asked to create another Pod.

You replace the standalone Pod with a Deployment and ask for three replicas. When you delete one of its Pods to test the setup, Kubernetes creates another with a different name and identity. You don't have to remember the old Pod's name, and the replacement isn't a repair of that old Pod.

On the next release, you change the application image. Instead of editing three running Pods, you change one template. Kubernetes gives the new template its own ReplicaSet, an object that maintains a requested count of Pods. For a time, the old and new ReplicaSets coexist while the release progresses.

The question during an incident is no longer just “Where is my Pod?” It's “Which object is supposed to act next, and what is stopping it?” Answering that question takes you from the Deployment to the ReplicaSet to the Pod, without guessing from a dashboard color.

**A Deployment declares how many copies of an application should run and what their Pods should look like, while its ReplicaSets create and remove Pods to maintain the counts assigned to each template revision.**

## Who Owns What

A Kubernetes controller watches objects and works to bring the cluster closer to what those objects request. That repeated comparison of requested and observed state is called *reconciliation*. The Deployment controller decides how many Pods each version should have. The ReplicaSet controller handles creation and deletion for one version. Neither runs the Java process itself.

```mermaid
flowchart TD
    A["Deployment orders-api"] --> B["ReplicaSet for current template"]
    A --> C["ReplicaSet for previous template"]
    B --> D["Current Pods"]
    C --> E["Previous Pods"]
```

1. The `Deployment orders-api` describes the application and its desired total replica count. It manages the `ReplicaSet for current template` and, after a template change, can also manage the `ReplicaSet for previous template`.
2. The `ReplicaSet for current template` creates or removes `Current Pods` to reach its assigned count. These Pods are copies of the same template, not individually named application instances you maintain.
3. The `ReplicaSet for previous template` manages `Previous Pods` while the previous version is being phased out. When that set is scaled to zero, it can remain as a record of the old template without keeping any old Pods running.

Read any of these objects in two parts. `spec` is what you ask for: three replicas, for example. `status` is what the system has observed and reported. A successful write to `spec` means the API accepted your request. It does not mean three Pods exist, have started Java, or can handle requests.

A *label* is a key-value string attached to an object. A *selector* is a rule that matches objects by their labels. The Deployment uses its selector to identify the workload it manages; the Pod template supplies labels that match that selector. This is why `app: orders-api` belongs in both places in the manifest. A label on the Deployment itself is not copied to its Pods unless you also put it in the template.

Matching labels and ownership are related but not interchangeable. An *owner reference* is metadata that identifies a managing object by its unique ID. A Deployment-managed ReplicaSet points to the Deployment, and a ReplicaSet-managed Pod points to its ReplicaSet. A matching object without a controlling owner may be adopted. An object already controlled by another owner is not simply taken over because a label matches. Don't design workloads that depend on overlapping selectors and adoption sorting them out.

Three replicas make sense for an API whose Pods can be replaced independently. If a customer starts a checkout on one replica, another replica must be able to continue it. If the first replica stores the only copy of the checkout in a local Java map, then replacing that Pod loses the checkout. The Deployment can restore a process count, not application state.

A standalone ReplicaSet can maintain a count, but it does not give you the Deployment's coordination between template revisions. For a long-running API you expect to release repeatedly, manage the Deployment and inspect its ReplicaSets. Don't maintain both as separate application manifests.

**Key points**
- A Deployment manages template revisions and assigns counts; a ReplicaSet maintains one assigned count.
- `spec` records a request; `status` reports an observation that can lag it.
- Labels let controllers find candidates; owner references record which object controls them.

## Run the Orders API

Start with a Java service that makes it easy to see which replica handled a request. This application returns the Pod name and a sample order status. The Pod name is useful as diagnostic information, not as a customer identifier or a place to store order state.

```java
package com.example.orders;

import java.util.Map;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }

    @GetMapping("/orders/{orderId}")
    public Map<String, String> getOrder(@PathVariable("orderId") String orderId) {
        return Map.of(
                "orderId", orderId,
                "status", "ACCEPTED",
                "replica", System.getenv().getOrDefault("POD_NAME", "local"));
    }

    @GetMapping("/ready")
    public Map<String, String> ready() {
        return Map.of("status", "ready");
    }
}
```

Use `spring-boot-starter-webmvc` in a Spring Boot project and keep the default HTTP port, `8080`. Package the application into a container image before applying the manifest. The image reference below is a placeholder: replace it with one your cluster can pull. Use a cluster and namespace where you can safely create and delete these example Pods. A namespace scopes the names of namespaced resources. A Deployment and its ReplicaSets only match objects in their own namespace.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: orders-api
  labels:
    app: orders-api
spec:
  replicas: 3
  revisionHistoryLimit: 3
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
          image: registry.example.com/shop/orders-api:1.4.0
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
            periodSeconds: 5
          resources:
            requests:
              cpu: "250m"
              memory: "512Mi"
            limits:
              memory: "768Mi"
```

Keep the three parts of the manifest separate in your head. `metadata` describes the Deployment object. `spec.selector` gives it a stable workload identity and cannot be changed on an existing `apps/v1` Deployment. `spec.template` is the blueprint for the Pods. Changing a label under the Deployment's top-level `metadata` does not roll the Pods. Changing a label under `spec.template.metadata` can, provided the template still matches the selector.

```mermaid
flowchart LR
    A["Deployment selector"] --> C["Template labels"]
    B["Replicas requested"] --> D["ReplicaSet count"]
    C --> E["Pod blueprint"]
    D --> F["Three Pod objects"]
    E --> F
```

1. The `Deployment selector` must match the `Template labels`. The API checks this relationship so the workload is not defined to produce Pods outside its own selector.
2. The `Replicas requested` value drives the `ReplicaSet count`. On the initial deployment there is one template revision, so its ReplicaSet gets the full count of three.
3. The `Template labels` become part of the `Pod blueprint`, alongside the container image, environment, readiness check, and resource settings. Each copy gets the same blueprint, not the same object identity.
4. The `ReplicaSet count` determines how many `Three Pod objects` the ReplicaSet works to maintain. The `Pod blueprint` supplies what goes into those objects. Object creation is not yet proof that the processes have started.

`POD_NAME` comes from the Pod's own metadata, exposed to the container as an environment variable. Every Pod runs the same Java code, but its name differs. The *readiness probe* is a periodic check that determines whether a container is ready to serve. Here it checks that the application can answer HTTP. In a real orders service, decide what must be working before sending requests to a replica; don't copy the sample endpoint as proof that the order path works.

The CPU and memory *requests* are amounts the scheduler accounts for when choosing a node. `250m` means one quarter of a CPU, and `512Mi` means 512 mebibytes of memory. The kernel enforces the memory limit reactively; a container that exceeds it can be OOM-killed. These are example values, not sizing advice for your JVM. A valid manifest still leaves Pods waiting if no node can fit their requests.

Save the manifest as `orders-deployment.yaml` and apply it:

```bash
kubectl apply -f orders-deployment.yaml
kubectl rollout status deployment/orders-api --timeout=120s
kubectl get deployment orders-api
kubectl get replicasets,pods -l app=orders-api
```

`kubectl apply` submits the declared configuration. `kubectl rollout status` reports progress and, by default, keeps waiting until the rollout completes or the command returns an error. The client timeout does not cancel reconciliation. To call the sample from your workstation, *port-forward* a local port to one selected Pod through Kubernetes. This verifies one replica, not traffic distribution across all three.

```bash
kubectl port-forward deployment/orders-api 8080:8080
```

```bash
curl --fail --silent http://localhost:8080/orders/42
```

The response includes the `replica` field with the name of the selected Pod. If that Pod is deleted, restart the port-forward to reach another one. The forward is tied to a Pod, even though you used the Deployment name to choose it.

**Key points**
- Put Pod labels, containers, readiness checks, and resource requests in `spec.template`.
- Keep the selector stable and make it specific to this workload within its namespace.
- `kubectl apply` writes the requested state; `kubectl rollout status` waits for the controller's result.

## Under the Hood

Follow the first `kubectl apply`, starting with an empty namespace. The API server is the entry point for Kubernetes reads and writes. The controllers run separately in `kube-controller-manager`. They do not execute as part of the API handler, and `kubectl` does not wait for either controller before reporting that the object was created.

```mermaid
sequenceDiagram
    participant CLI as kubectl
    participant API as API server
    participant DC as Deploy ctrl
    participant RC as RS ctrl
    participant S as Scheduler
    CLI->>API: Apply Deployment
    API-->>CLI: Return stored object
    API-->>DC: Deliver Deployment event
    DC->>API: Create ReplicaSet
    API-->>RC: Deliver ReplicaSet event
    RC->>API: Create Pod objects
    API-->>S: Deliver unscheduled Pods
    S->>API: Bind Pods to nodes
```

1. `kubectl` sends `Apply Deployment` to the `API server`, which checks the request and stores the Deployment. `Return stored object` acknowledges the write, not the existence of any Pods.
2. The `API server` delivers a Deployment event to `Deploy ctrl` over a watch, a stream of changes to Kubernetes objects. The watch is independent of the client response; the diagram does not require the response to arrive first.
3. `Deploy ctrl` submits `Create ReplicaSet` to the `API server`. It gives that set the initial template and target count and identifies the Deployment as its controlling owner.
4. The `API server` delivers the ReplicaSet event to `RS ctrl`. That controller now has a desired count to compare with its observed Pods.
5. `RS ctrl` submits `Create Pod objects` to the `API server`. The Pods come from the ReplicaSet template and identify the ReplicaSet as their controlling owner.
6. The `API server` delivers `unscheduled Pods` to `Scheduler`. These Pods have no assigned node; the scheduler evaluates each one against node capacity and other placement requirements.
7. `Scheduler` uses `Bind Pods to nodes` to record each feasible assignment through the `API server`. A binding hands the next stage to the selected node; it does not start the container itself.

**What exists before the request.** When `kube-controller-manager` starts these controllers, it sets up *informers*: components that list objects, watch changes, and maintain local caches. The Deployment controller uses caches for Deployments, ReplicaSets, and Pods; the ReplicaSet controller uses caches for ReplicaSets and Pods. Event handlers add object keys, such as a namespace and name, to a *work queue*. Controller workers take keys from their own queues and reconcile against the current cache view. The queue is not a log of every command that must be replayed. If your update arrives while work is pending, the worker can observe the newer state when it processes the key.

**How a revision is chosen.** The Deployment controller finds the ReplicaSets it controls and looks for one whose Pod template matches the Deployment's current template, ignoring the controller-added `pod-template-hash` label in the comparison. If none matches, it computes a hash from the Pod template, with a collision count available to distinguish conflicting hashes. It uses the hash in the new ReplicaSet name and adds it to that set's selector and template labels. The stable `app: orders-api` label ties the versions to the same workload; the hash separates the sets so the new one doesn't count old Pods as its own. Don't set `pod-template-hash` yourself.

**How the count is maintained.** The ReplicaSet controller looks at the Pods relevant to the set, checks ownership, and works out the difference between the requested count and the active Pods it observes. It makes API requests to create missing Pods or delete excess ones. Its cache can lag its own writes, so the controller tracks *expectations* for creations and deletions it has initiated. It waits for those changes to be observed, subject to expiry, rather than immediately reacting to the same apparent shortfall twice. This is why “three” is a reconciliation target, not a promise that exactly three Pod objects exist at every instant.

**When Java starts.** On the assigned node, the `kubelet` watches the Pods assigned there and asks the container runtime to prepare and start their containers. The kubelet runs the configured readiness check and reports Pod status back to the API server. The ReplicaSet and Deployment controllers observe the resulting state and report their own counts. A Pod can be `Running` before the Java HTTP server answers. The ReplicaSet counts a Pod as available once it has stayed Ready for the set's `minReadySeconds`. The Deployment copies its setting, which defaults to zero, to the current ReplicaSet and sums availability across its ReplicaSets.

**What changes on the next write.** If you change only `spec.replicas`, the template still matches and the Deployment adjusts counts without creating a new revision. If you change the container image in the template, the Deployment needs a ReplicaSet for that different template. The default `RollingUpdate` strategy coordinates counts across the old and new sets rather than editing running Pods. If you delete one Pod, you change neither the replica target nor the template. The ReplicaSet observes the shortfall and creates a replacement under the same revision.

### See It Yourself

In one terminal, watch Pods and display their template hashes. In a second terminal, get the owner of a Pod, then the owner of that ReplicaSet. The example assumes `orders-api` is the only workload using that label in the namespace.

```bash
kubectl get pods -l app=orders-api -L pod-template-hash --watch
```

```bash
pod=$(kubectl get pods -l app=orders-api -o jsonpath='{.items[0].metadata.name}')
replica_set=$(kubectl get pod "$pod" \
  -o jsonpath='{.metadata.ownerReferences[?(@.controller==true)].name}')

kubectl get rs "$replica_set" \
  -o jsonpath='{.metadata.ownerReferences[?(@.controller==true)].name}{"\n"}'
kubectl delete pod "$pod"
```

The owner printed for the ReplicaSet is `orders-api`. In the watch, look for a new Pod under the same ReplicaSet, not a new ReplicaSet. The old Pod can still be terminating while the replacement starts. You might not see every intermediate count: different controllers report status independently, and the watch can advance faster than a terminal reader can follow.

**Key points**
- API writes, controller reconciliation, scheduling, and container startup happen separately.
- The template hash separates revisions; owner references connect the control chain.
- A scale change adjusts counts, a template change can create a revision, and a Pod deletion asks neither.

## Diagnose Before You Patch

When a release stalls, identify the first handoff that has not completed. The Deployment's `.metadata.generation` identifies the current version of its desired state. `.status.observedGeneration` tells you the generation the controller last reported observing. If the observed number is older, don't read the remaining status fields as a verdict on the latest change. Once it catches up, check the ReplicaSet counts and individual Pods.

*Updated* replicas use the current template. *Ready* replicas report readiness. *Available* replicas have met their owning ReplicaSet's readiness-duration requirement. These counts answer different questions. A Deployment can still have available Pods from the old template while none of the updated Pods can serve.

```mermaid
flowchart TD
    A["Inspect Deployment"] --> B{"Current generation observed"}
    B -->|No| C["Check controller progress"]
    B -->|Yes| D{"Current ReplicaSet exists with a nonzero target"}
    D -->|No| I["Inspect Deployment conditions and events"]
    D -->|Yes| J{"Expected current Pods created"}
    J -->|No| E["Inspect ReplicaSet events"]
    J -->|Yes| F{"Current Pods scheduled"}
    F -->|No| G["Inspect Pod scheduling events"]
    F -->|Yes| H["Inspect container and readiness"]
```

1. `Inspect Deployment` starts with the desired and reported state. `Current generation observed` asks whether the controller's status refers to the spec you are debugging.
2. On `No`, `Check controller progress` means looking for lag or errors before making another spec change. On `Yes`, check whether the current ReplicaSet exists and has a nonzero target.
3. If the current ReplicaSet is missing or its target is zero, `Inspect Deployment conditions and events` to see why it has not assigned Pod creation to that set. If the target is positive but expected Pods are missing, `Inspect ReplicaSet events` for a rejected creation, such as a resource quota.
4. If the expected Pods exist, check `Current Pods scheduled`. On `No`, `Inspect Pod scheduling events` for a reason the Pod cannot be placed, such as insufficient requested memory capacity.
5. If `Current Pods scheduled` is `Yes`, `Inspect container and readiness`. At that point the node can report image-pull failures, container exits, or readiness failures. Those are different causes with different fixes.

```bash
kubectl get deployment orders-api \
  -o 'custom-columns=NAME:.metadata.name,GEN:.metadata.generation,OBSERVED:.status.observedGeneration,DESIRED:.spec.replicas,UPDATED:.status.updatedReplicas,READY:.status.readyReplicas,AVAILABLE:.status.availableReplicas'
kubectl describe deployment orders-api
kubectl get rs,pods -l app=orders-api -o wide
```

Use `kubectl describe rs <name>` to inspect creation failures and `kubectl describe pod <name>` to inspect placement and startup. If the container started, `kubectl logs <name> -c orders` gets its application logs. For a restarted container, add `--previous` to inspect the previous instance if its logs are still available. Logs from Java won't explain a Pod that never got a node or never pulled its image.

**Change the owner, not the symptom.** Suppose the API needs four replicas. Editing a managed ReplicaSet is the wrong interface: the Deployment can reconcile its count back. Scale the Deployment instead. If you manage it from a manifest, change `spec.replicas` there too, or the next apply can restore the old number.

```bash
# Wrong: the Deployment still owns this ReplicaSet's target.
kubectl scale "rs/$replica_set" --replicas=4

# Right: change the Deployment's target for an imperative test.
kubectl scale deployment/orders-api --replicas=4
```

**Give the new build a distinct image reference.** Overwriting a tag in the registry does not change the Pod template recorded by Kubernetes. It doesn't update running containers. Newly created Pods might then run different bytes under the same image string, depending on pull policy and what the node has cached. Publish a new release reference and change the template. For strict reproducibility, use an image digest, a content identifier that pins the image rather than a reusable tag.

```bash
# Wrong: reusing the same image string changes no template field.
kubectl set image deployment/orders-api \
  orders=registry.example.com/shop/orders-api:1.4.0

# Right: publish 1.4.1 first, then use its distinct reference.
kubectl set image deployment/orders-api \
  orders=registry.example.com/shop/orders-api:1.4.1
```

The `set image` commands demonstrate the difference against the original manifest in a lab. In a deployment pipeline, make the equivalent image change in the source manifest and apply it. Otherwise the live change and the next pipeline run can disagree about which build to run.

**Leave room for replacement work.** The default strategy can create extra Pods during a release. If nodes only have room for the current replicas, a new Pod may wait for capacity. Pods that are terminating can also keep holding resources until they exit. Even when there is space, new Java processes need time for startup and may have cold caches. Removing working capacity while the new processes are warming puts more load on the remaining Pods. A replacement consumes resources before it necessarily contributes useful throughput.

If progress stalls long enough, the Deployment can report `ProgressDeadlineExceeded`. It does not automatically roll back just because it reports that condition. Diagnose the failed handoff before deciding what to change. Reapplying the same spec does not free node capacity, fix a bad image, or make an HTTP readiness check succeed.

**Key points**
- Compare desired and observed generations before interpreting counts for a recent change.
- ReplicaSet events explain failed creation; Pod events explain placement and startup.
- Change replica count and image at the Deployment, and keep the declared configuration in sync.
- A release needs headroom for extra, starting, and terminating Pods.

## What a Deployment Is NOT

```mermaid
flowchart LR
    A["Deployment"] --> B["Replaceable Pods"]
    C["Service"] --> B
    D["Durable data store"] --> E["Order data"]
    F["Capacity and placement"] --> G["Failure tolerance"]
    B --> G
```

1. The `Deployment` maintains `Replaceable Pods` through its ReplicaSets. It describes which processes should exist, not how clients find them.
2. A `Service`, a Kubernetes object that gives clients a stable way to reach changing Pods, targets the same `Replaceable Pods`. It handles a different part of the design.
3. A `Durable data store` keeps `Order data` independently of Pod lifetimes. Creating an additional Pod does not create another durable copy of the data.
4. `Capacity and placement` contribute to `Failure tolerance` by making room for replicas and determining where they run. `Replaceable Pods` contribute by allowing lost copies to be recreated. Neither contribution alone is a guarantee that requests keep succeeding.

### Not a stable network address

A replacement Pod can have a new IP address. Hard-coding a Pod IP works until that Pod disappears. Use a Service when other applications need a stable destination for the API. The Deployment and Service can use the same workload label, but they do different jobs: one maintains processes; the other selects network endpoints. The earlier port-forward tests a single Pod and is not the application's production entry point.

### Not a state replication mechanism

Three `orders-api` Pods do not make three copies of an order. They make three running copies of the code that processes an order. An in-memory cart, a local file, or an uncommitted database transaction doesn't migrate when a Pod is replaced. Put durable order data in a store with its own persistence and recovery design. If each workload member needs a stable identity and its own persistent data, consider a StatefulSet, which is designed to preserve instance identity across Pod replacement. That still doesn't implement application-level data replication for you.

### Not a guarantee of uptime

Three replicas can share a node unless placement rules or cluster conditions spread them. All three can also make the same bad call to a failing database. The Deployment restores the requested replica count when the cluster can act, but does not guarantee recovery within a fixed time or enough capacity during the loss. Choose placement, resource headroom, and readiness checks based on the failure you need to survive. Confirm them under load rather than inferring uptime from `replicas: 3`.

**Key points**
- A Deployment maintains processes; a Service gives clients a stable destination.
- More Pods do not make application data durable.
- Replica count helps with recovery, but capacity and placement determine what failures you can tolerate.

## Putting It All Together

The practical test is to make three changes and predict what Kubernetes will replace. Start with the manifest running three healthy replicas. Delete one Pod, scale to four, and then publish and apply a new image. Wait for each change to settle before starting the next, so the observations don't overlap.

```mermaid
flowchart TD
    A["Create Deployment"] --> B["One ReplicaSet with three Pods"]
    B --> C["Delete one Pod"]
    C --> D["Same ReplicaSet replaces it"]
    D --> E["Scale Deployment to four"]
    E --> F["Same ReplicaSet adds a Pod"]
    F --> G["Apply new image in template"]
    G --> H["New ReplicaSet takes over"]
```

1. `Create Deployment` starts reconciliation. `One ReplicaSet with three Pods` is the initial settled state: one template and one replica target.
2. `Delete one Pod` removes a member without editing the Deployment. `Same ReplicaSet replaces it` because the requested count is still three.
3. `Scale Deployment to four` changes the requested count. `Same ReplicaSet adds a Pod` because the template hash stays the same.
4. `Apply new image in template` changes what future Pods should run. `New ReplicaSet takes over` as the Deployment moves capacity to the new revision and reduces the previous set to zero. The old set can remain for revision history.

Use the deletion from **See It Yourself** for the first change. For the second, edit `spec.replicas` to `4` in `orders-deployment.yaml`, save it, and run the following commands. For the third, change the `orders` container image in the same file to the build you published, then run them again.

```bash
kubectl apply -f orders-deployment.yaml
kubectl rollout status deployment/orders-api --timeout=120s
kubectl get rs -l app=orders-api \
  -o 'custom-columns=NAME:.metadata.name,DESIRED:.spec.replicas,READY:.status.readyReplicas,IMAGE:.spec.template.spec.containers[0].image'
kubectl rollout history deployment/orders-api
```

After deletion, expect a different Pod name but the same ReplicaSet. After scaling, expect a target of four in that same set. After the image change settles, expect four replicas in the new set and a target of zero in the old one. The manifest's `revisionHistoryLimit: 3` allows Kubernetes to keep up to three old ReplicaSets after cleanup; those records preserve templates, not running standby copies.

When the observations don't match, follow the ownership chain from Deployment to ReplicaSet to Pod. Ask whether the latest spec has been observed, whether the current set has a nonzero target, whether it could create the Pods, and whether those Pods could start and become ready. Make the smallest correction at the layer that owns the problem.

**Key points**
- Pod deletion tests replacement; replica count changes test scaling; template changes test revision management.
- Inspect ReplicaSets to see where the Deployment assigned capacity and which image each set uses.
- Follow desired state down the ownership chain and observed status back up before intervening.
