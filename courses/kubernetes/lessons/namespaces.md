# Namespaces

Two teams deploy `checkout-api` to the same Kubernetes cluster. One uses it to test unfinished changes. The other uses it to verify release candidates. Both teams started from the same deployment files, so their objects have the same names.

The development team changes `checkout-config`, a ConfigMap that holds the text the Java app returns from `/banner`. Then the release team replaces its running copies of the app and gets the development banner. The two teams thought they had separate copies. In fact, they had been updating the same objects.

They split the objects between `checkout-dev` and `checkout-stage`. Now each environment has a Deployment that manages its own running copies, a Service that gives those copies a stable address, and a ConfigMap with its own banner. The Java image and the names in the deployment file stay the same.

The release team can now change its configuration without touching development. But both environments still use the same cluster. Before calling them isolated, you need to know what Kubernetes separates, what it shares, and which controls you have to add yourself.

**A Kubernetes namespace is a named scope within a cluster that gives objects such as Deployments, Services, and ConfigMaps separate identities and a place to apply policy.**

## Scope Starts With the API

When you ask Kubernetes for a ConfigMap called `checkout-config`, the name alone does not identify the object. The Kubernetes API also needs the namespace. The pair `checkout-dev/checkout-config` identifies one ConfigMap; `checkout-stage/checkout-config` identifies another. Changing one does not update the other.

An object's *scope* tells you whether its API address includes a namespace. A namespaced object belongs to exactly one namespace. A cluster-scoped object belongs to the cluster as a whole. A Namespace is itself cluster-scoped: you can create `checkout-stage`, but you cannot create it inside `checkout-dev`. Namespaces do not nest.

```mermaid
flowchart TD
    R["Kubernetes API"] --> D["Namespace checkout-dev"]
    R --> S["Namespace checkout-stage"]
    R --> N["Node worker-1"]
    D --> C1["ConfigMap checkout-config"]
    S --> C2["ConfigMap checkout-config"]
```
1. **Kubernetes API** addresses **Namespace checkout-dev** and **Namespace checkout-stage** by name at cluster scope. Neither Namespace has a parent.
2. **Kubernetes API** also addresses **Node worker-1** at cluster scope. A Node represents a worker machine, and it can run application copies from both namespaces.
3. **Namespace checkout-dev** supplies the scope for its **ConfigMap checkout-config**. A lookup in `checkout-dev` finds this copy.
4. **Namespace checkout-stage** supplies a different scope for its **ConfigMap checkout-config**. The shared name does not link the copies.

Name uniqueness is also specific to the type of resource. A Service and a Deployment can both be called `checkout-api` in `checkout-stage`; two Deployments cannot. The user-facing name is not a permanent identity, either. If you delete and recreate a Namespace with the same name, the replacement gets a new unique identifier, `metadata.uid`.

You can ask your cluster which types are namespaced. This is more reliable than inferring scope from what a resource does. A PersistentVolumeClaim, which requests storage for an application, is namespaced. A PersistentVolume, which represents the storage made available to the cluster, is not.

```bash
kubectl api-resources --namespaced=true
kubectl api-resources --namespaced=false
```

A `kubectl` *context* selects a cluster, a credential entry, and optionally a default namespace. For an ordinary namespaced command such as `kubectl get configmaps`, `-n` selects the namespace for that invocation. Without it, the command uses the context's namespace, or `default` if the context does not specify one. A manifest can also declare its own `metadata.namespace`. These are rules for selecting the target, not rules that grant access to it.

**Key points**
- Identify a namespaced object by resource type, namespace, and name.
- Namespace objects themselves are cluster-scoped and do not nest.
- Use `kubectl api-resources` to check scope rather than guessing.

## Deploy the Same Java App Twice

The example uses one Java image and one workload manifest. The only input that differs is the `banner` value stored in each namespace. Using the JDK's HTTP server keeps the example focused on how configuration reaches the process, rather than on how a web framework reads it.

```mermaid
flowchart TD
    D["Checkout files"] --> V["checkout-dev"]
    D --> S["checkout-stage"]
    V --> VC["Development ConfigMap"]
    S --> SC["Staging ConfigMap"]
    VC --> VA["Development Java process"]
    SC --> SA["Staging Java process"]
```
1. **Checkout files** describe the same Deployment and Service. You apply them once to **checkout-dev** and once to **checkout-stage**.
2. **checkout-dev** contains the **Development ConfigMap**, and **checkout-stage** contains the **Staging ConfigMap**. Both objects have the API name `checkout-config`.
3. The **Development ConfigMap** provides the banner for the **Development Java process**. The application copy in development does not look in staging.
4. The **Staging ConfigMap** provides a different banner for the **Staging Java process**. Both processes run the same image and read the same environment variable.

Save this class as `src/com/example/checkout/CheckoutApplication.java`. It reads configuration once at process startup. Missing configuration is an error rather than a reason to serve an ambiguous fallback banner.

```java
package com.example.checkout;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

public final class CheckoutApplication {
    public static void main(String[] args) throws IOException {
        String banner = System.getenv("CHECKOUT_BANNER");
        if (banner == null || banner.isBlank()) {
            throw new IllegalStateException("CHECKOUT_BANNER is required");
        }

        byte[] response = (banner + "\n").getBytes(StandardCharsets.UTF_8);
        HttpServer server = HttpServer.create(new InetSocketAddress(8080), 0);
        server.createContext("/banner", exchange -> {
            try {
                exchange.getResponseHeaders()
                        .set("Content-Type", "text/plain; charset=utf-8");
                exchange.sendResponseHeaders(200, response.length);
                exchange.getResponseBody().write(response);
            } finally {
                exchange.close();
            }
        });
        server.start();
    }
}
```

Build the image using this `Dockerfile`. Replace `registry.example.com/course/checkout-api` in both the commands and the workload manifest with a repository you can push to and your cluster can pull from.

```dockerfile
FROM eclipse-temurin:25-jdk
WORKDIR /app
COPY src/com/example/checkout/CheckoutApplication.java .
RUN javac --add-modules jdk.httpserver -d classes CheckoutApplication.java
ENTRYPOINT ["java", "--add-modules", "jdk.httpserver", "-cp", "/app/classes", "com.example.checkout.CheckoutApplication"]
```

```bash
docker build -t registry.example.com/course/checkout-api:1.0.0 .
docker push registry.example.com/course/checkout-api:1.0.0
```

Put the cluster-scoped objects in `namespaces.yaml`. The `metadata.name` of each Namespace is the name that later appears in namespaced commands.

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: checkout-dev
---
apiVersion: v1
kind: Namespace
metadata:
  name: checkout-stage
```

Put the workload in `checkout.yaml`. A Pod is the unit Kubernetes schedules onto a Node; here each Pod runs one Java container. A *label* is a key-value tag on an object, and a *selector* matches objects by their labels. The Deployment and Service both use the `app.kubernetes.io/name` label, but neither needs an environment suffix to keep the two sets of Pods separate.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: checkout-api
spec:
  replicas: 1
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  selector:
    matchLabels:
      app.kubernetes.io/name: checkout-api
  template:
    metadata:
      labels:
        app.kubernetes.io/name: checkout-api
    spec:
      containers:
        - name: app
          image: registry.example.com/course/checkout-api:1.0.0
          ports:
            - name: http
              containerPort: 8080
          env:
            - name: CHECKOUT_BANNER
              valueFrom:
                configMapKeyRef:
                  name: checkout-config
                  key: banner
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
            limits:
              cpu: 500m
              memory: 256Mi
---
apiVersion: v1
kind: Service
metadata:
  name: checkout-api
spec:
  selector:
    app.kubernetes.io/name: checkout-api
  ports:
    - port: 80
      targetPort: http
```

`configMapKeyRef` means “take this key from a ConfigMap in the Pod's namespace.” It has no namespace field. The Service is local in a different sense: its selector finds backends in the Service's own namespace, even though the same label appears on Pods in both environments. Neither lookup falls back to `default`.

Use a lab cluster where you have permission to create Namespaces and the workload objects. Create the Namespaces first, then the configuration, then the workloads. The two `create configmap` commands are for first-time setup; rerunning them does not overwrite existing objects.

```bash
kubectl apply -f namespaces.yaml

kubectl -n checkout-dev create configmap checkout-config \
  --from-literal=banner=checkout-dev
kubectl -n checkout-stage create configmap checkout-config \
  --from-literal=banner=checkout-stage

kubectl -n checkout-dev apply -f checkout.yaml
kubectl -n checkout-stage apply -f checkout.yaml
```

The workload file deliberately omits `metadata.namespace` so the same file can go to either destination. For an environment-specific object you never intend to apply elsewhere, putting the namespace in the file can be clearer. If you supply both a manifest namespace and an explicit `-n` to `kubectl apply`, they must agree; the flag is not a tool for rewriting the manifest.

**Key points**
- Reuse the image and workload file; create configuration in each destination.
- A Pod's ConfigMap reference and a Service's Pod selector both stay within their namespace.
- Set the deployment target explicitly when a manifest can go to more than one namespace.

## Under the Hood

Start with `kubectl -n checkout-stage create configmap checkout-config --from-literal=banner=checkout-stage`. The namespace is not just a field that gets attached for display. It affects request routing, permission checks, and the storage key. Later, it determines which object the worker reads when it prepares the Java container.

### From the command to a stored object

At startup, `kube-apiserver`, the process that serves the Kubernetes API, installs handlers for the resource types it serves. The built-in API has `/api/v1/namespaces` for Namespace objects, and `/api/v1/namespaces/{namespace}/configmaps` for ConfigMaps in one namespace. The first route creates scopes; the second creates objects inside a scope. The API server sets up these handlers at startup, not each time a Namespace is created.

The API server also sets up *admission*: checks and changes applied to an incoming write before storage. The `NamespaceLifecycle` admission plugin uses a local cache of Namespace objects kept current through a list and a watch. A list gets the starting set of objects; a watch streams changes. Reusing the cache avoids an extra storage read for every ordinary write. The plugin can make a live lookup when it cannot rely on the cache, including when it does not find a namespace there.

```mermaid
sequenceDiagram
    participant K as kubectl
    participant A as API server
    participant N as NamespaceLifecycle
    participant E as etcd
    K->>A: POST stage ConfigMap
    A->>A: Check identity and permissions
    A->>N: Check checkout-stage
    N-->>A: Allow create
    A->>E: Create stage storage key
    E-->>A: Confirm committed write
    A-->>K: HTTP 201 Created
```
1. **kubectl** reads the cluster and credential entry from its configuration, takes `checkout-stage` from `-n`, and calls the typed Kubernetes client through `ConfigMaps(namespace).Create`. The client sends a `POST` to `/api/v1/namespaces/checkout-stage/configmaps` on the **API server**.
2. The **API server** authenticates the caller, then authorizes the request. It checks whether that identity may `create` `configmaps` in `checkout-stage`, not whether the caller can write to some other namespace.
3. The **API server** passes the write through admission. **NamespaceLifecycle** checks the target Namespace for this ordinary namespaced create. The namespace in the request path is authoritative; a conflicting namespace in the object body cannot redirect the write.
4. **NamespaceLifecycle** lets the create proceed when `checkout-stage` exists and is not terminating. This is not a blanket approval: subsequent checks and storage can still reject the request.
5. For an accepted object, the **API server** uses the Kubernetes generic registry, `genericregistry.Store`, to create the ConfigMap in **etcd**, the cluster's key-value store. With the default storage prefix, the key is `/registry/configmaps/checkout-stage/checkout-config`.
6. **etcd** confirms the write to the **API server**. Creation is atomic for that key: two concurrent requests cannot both create that ConfigMap. The development ConfigMap uses a different key.
7. The **API server** returns `HTTP 201 Created` to **kubectl**. This confirms creation of the ConfigMap, not deployment of the Java process or use of the new value by any existing process.

One storage service can hold both ConfigMaps because their keys differ. Kubernetes does not provision a new database when you create a Namespace. That design makes namespaces inexpensive compared with separate clusters, but writes from both environments still use shared API server and storage capacity.

### From stored objects to a running process

Applying the Deployment starts a separate chain of work. A *controller* is a long-running component that observes objects and acts to bring actual state closer to the requested state. The Deployment controller in `kube-controller-manager` creates a ReplicaSet in the Deployment's namespace. A ReplicaSet maintains a requested number of Pods; its controller creates those Pods in the same namespace.

```mermaid
flowchart LR
    D["Deployment"] --> R["ReplicaSet"]
    R --> P["Unscheduled Pod"]
    P --> S["Scheduler"]
    S --> K["Kubelet"]
    C["ConfigMap in Pod namespace"] --> K
    K --> J["Java process"]
```
1. The **Deployment** causes the Deployment controller to create a **ReplicaSet**. The ReplicaSet records which Pod template and number of copies the controller should maintain.
2. The **ReplicaSet** causes the ReplicaSet controller to create an **Unscheduled Pod**. At this point the API contains the Pod, but no worker has been assigned to run it.
3. The **Scheduler**, `kube-scheduler`, sees the **Unscheduled Pod**, selects a suitable Node, and records the assignment through the API server.
4. The **Kubelet**, the agent on that Node, sees the assigned Pod through the API server. The **Scheduler** does not start the container or call the kubelet directly.
5. The **Kubelet** resolves `checkout-config` against the **ConfigMap in Pod namespace**. It uses the Pod's namespace and the reference's name and key. It does not search other namespaces if the lookup fails.
6. The **Kubelet** supplies `CHECKOUT_BANNER` as part of the container's startup environment. The **Java process** reads it with `System.getenv`; it makes no Kubernetes API call.

These steps do not run on one request thread. Controllers use watch-fed caches and work queues, and the scheduler and kubelet operate independently. If the kubelet cannot resolve a required ConfigMap or key, container setup fails and the kubelet retries. You can have a stored Deployment, a scheduled Pod, and no running Java process at the same time. There is no dedicated controller, worker thread, or Node created for each namespace.

Changing a ConfigMap does not rewrite a running process's environment. To pick up a changed banner with this design, replace the Pods after updating the ConfigMap. Editing the ConfigMap alone also does not change the Deployment's Pod template, so it does not trigger a rollout.

### See It Yourself

In one terminal, watch ConfigMaps in staging. In a second terminal, create a new ConfigMap named `scope-trace` in the same lab namespace. Use a fresh name if you repeat the experiment.

```bash
kubectl -n checkout-stage get configmaps \
  --watch --output-watch-events -o yaml
```

```bash
kubectl -n checkout-stage create configmap scope-trace \
  --from-literal=owner=checkout --v=8
```

Find the namespace in the request path in the second terminal and the `ADDED` event for `scope-trace` in the first. The client trace shows the HTTP exchange, not the admission plugin or the etcd transaction. The watch shows the result as an API object. Keep verbose traces to lab data rather than sharing logs from commands that may handle sensitive content.

**Key points**
- The namespace is part of the request path, authorization scope, and storage key.
- Namespace admission checks that a target exists and accepts new objects.
- API writes and container startup are separate steps with different failure modes.
- ConfigMap values injected as environment variables are read at container startup.

## Guardrails and Failure Modes

The first production failure is often a successful command pointed at the wrong place. The reusable `checkout.yaml` has no namespace. If the active context defaults to `checkout-dev`, an unqualified apply can succeed there while you believe you updated staging. An explicit namespace fixes only half the problem: another cluster can also have a Namespace named `checkout-stage`.

Suppose `checkout-lab` is the name of the intended context in your kubeconfig. Prefer the second command in scripts and release instructions.

```bash
kubectl apply -f checkout.yaml  # Wrong: both targets depend on local context.
kubectl --context checkout-lab -n checkout-stage apply -f checkout.yaml  # Right: selects both targets.
```

### Leave room for replacement Pods

A ResourceQuota limits aggregate resource use in a namespace. It is enforced when API writes would consume quota; it does not reserve capacity on worker machines. For example, this `checkout-quota.yaml` caps the number of non-terminal Pods charged to staging. It counts Pods from other applications in the same namespace too.

```yaml
apiVersion: v1
kind: ResourceQuota
metadata:
  name: checkout-budget
  namespace: checkout-stage
spec:
  hard:
    pods: "4"
```

Imagine staging now runs four copies of `checkout-api`. The Deployment's rolling-update settings permit one extra Pod and require all four copies to stay available during the update. If all four count against quota, the ReplicaSet cannot create the fifth. The Deployment update itself can succeed because the update does not create that Pod synchronously.

```mermaid
flowchart TD
    U["Deployment update accepted"] --> R["ReplicaSet requests fifth Pod"]
    R --> Q["Quota allows four Pods"]
    Q --> F["Pod creation denied"]
    F --> W["Rollout waits"]
```
1. **Deployment update accepted** means Kubernetes stored the new Pod template. It says nothing about whether a replacement Pod can be created.
2. **ReplicaSet requests fifth Pod** because the update permits one extra Pod and does not permit an available old copy to be taken away first.
3. **Quota allows four Pods** means those four existing Pods have already used every Pod slot available under `checkout-budget`.
4. **Pod creation denied** means there is no fifth Pod object to inspect. Look for the create error on the ReplicaSet instead.
5. **Rollout waits** because no new Pod has become available and the current strategy does not allow an old one to go first.

```bash
kubectl -n checkout-stage describe resourcequota checkout-budget
kubectl -n checkout-stage describe replicasets \
  -l app.kubernetes.io/name=checkout-api
```

One fix is to budget for five Pods when four are steady state and this is the only workload using that quota. With multiple applications, budget for the updates you allow to overlap. Another fix is to allow an old copy to go away first, but that trades rollout headroom for temporarily lower serving capacity. Neither fix guarantees a successful rollout if the cluster has no suitable Node for a new Pod.

### Treat namespace deletion as bulk deletion

Deleting a Namespace requests deletion of its contents. The Namespace enters `Terminating`, and ordinary creates into it are rejected. The namespace controller discovers namespaced resource types, requests deletion of their objects, and checks that cleanup has completed before removing its own finalizer. A *finalizer* is a marker that keeps an object from disappearing until the responsible component finishes cleanup.

If an extension API is unavailable or an object's finalizer is stuck, the Namespace can remain in `Terminating`. Start with its conditions, which report the cleanup problems the controller has found. Removing finalizers by force is not equivalent to completing cleanup, and can leave objects or external resources behind. Storage needs a separate check: deleting a claim does not tell you by itself whether the underlying volume will be retained or deleted.

```bash
kubectl describe namespace checkout-stage
kubectl -n checkout-stage get persistentvolumeclaims
```

A namespace per test environment can make cleanup convenient. At higher churn, though, every create and delete adds API work, and cleanup has to account for all the resource types and objects involved. Give temporary namespaces an owner and an expiry rule before you automate their creation at scale.

**Key points**
- Make both the cluster context and the namespace explicit in automation.
- Budget quota for temporary rollout demand as well as steady-state replicas.
- When quota rejects a Pod create, inspect the ReplicaSet, not a nonexistent Pod.
- Diagnose stuck namespace cleanup before considering any change to finalizers.

## What a Namespace Is NOT

A namespace answers “which objects?” It does not, on its own, answer “who may change them?”, “who may connect?”, or “what infrastructure do they share?” Those questions have different controls and different ways to verify the result.

```mermaid
flowchart TD
    S["Namespace scope"] --> A["API permissions"]
    S --> T["Traffic permissions"]
    S --> I["Infrastructure isolation"]
```
1. **Namespace scope** gives policy authors a way to name a set of objects. Creating the scope does not establish any of the three controls in the diagram.
2. **API permissions** govern what an identity may do through the Kubernetes API. They can differ between development and staging even when the objects have identical names.
3. **Traffic permissions** govern connections between workloads. Separation of object names does not imply separation of traffic.
4. **Infrastructure isolation** concerns shared components such as Nodes and the control plane. Two namespaces can still be affected by the same machine failure or API overload.

### A grant of API access

Role-based access control, or RBAC, grants permissions through roles and bindings. A RoleBinding grants its subjects the referenced permissions within the binding's namespace. Creating `checkout-stage` does not grant a release engineer permission to deploy there, and permission to deploy in `checkout-dev` need not extend to staging. Check the current identity instead of inferring access from a namespace name.

```bash
kubectl auth can-i create deployments.apps -n checkout-dev
kubectl auth can-i create deployments.apps -n checkout-stage
```

An authorization check answers whether that action is permitted for the current identity. It does not check whether admission will accept the submitted object, whether there is quota headroom, or whether the app will start.

### A network firewall

In a Pod with the usual cluster DNS search configuration, the short name `checkout-api` resolves to the Service in that Pod's namespace. A development Pod can still address staging explicitly as `checkout-api.checkout-stage.svc.cluster.local` if the cluster's DNS domain is `cluster.local`. DNS selects an address; it does not decide whether a connection should be allowed.

A NetworkPolicy specifies allowed traffic for selected Pods when your cluster's network implementation enforces it. If development must not reach staging, configure and test traffic rules. Listing the policies is a useful first step, but the presence of an object is not a connection test.

```bash
kubectl -n checkout-stage get networkpolicy
```

### A separate cluster

Namespaces share the API server and can share Nodes. A noisy neighbor can put pressure on shared resources, and a worker failure can affect Pods in multiple namespaces. Quotas and permissions reduce particular risks, but neither gives an environment its own failure domain, meaning infrastructure that can fail without taking the other environment with it.

For cooperating teams, shared infrastructure is often worth the savings in cost and operations. If release testing must survive a development-cluster outage, or the teams cannot share the same administrative trust boundary, consider separate clusters rather than adding more namespaces to the same one.

**Key points**
- Configure and verify API permissions separately from object scope.
- Use enforced traffic policy when cross-namespace connections must be restricted.
- Choose separate clusters when a shared control plane is itself the risk.

## Putting It All Together

Verify the split at two levels. First inspect the API objects in both namespaces. Then make each Java process tell you which configuration it actually received. Seeing two ConfigMaps is not proof that two containers are running with the right configuration.

```mermaid
flowchart TD
    C["Confirm context"] --> O["Inspect both namespaces"]
    O --> D["Forward development port"]
    O --> S["Forward staging port"]
    D --> B["Compare banner responses"]
    S --> B
```
1. **Confirm context** identifies the cluster you are about to inspect. An explicit namespace does not protect against picking the wrong cluster.
2. **Inspect both namespaces** confirms that both have their own Deployment, Service, and ConfigMap and that their rollouts complete.
3. **Forward development port** opens a local path to a Pod behind the development Service.
4. **Forward staging port** does the same for staging, using a different port on your machine.
5. **Compare banner responses** checks that each running Java process received the expected value, not merely that the values are stored in Kubernetes.

```bash
kubectl config current-context
kubectl -n checkout-dev get deployments,services,configmaps
kubectl -n checkout-stage get deployments,services,configmaps
kubectl -n checkout-dev rollout status deployment/checkout-api --timeout=90s
kubectl -n checkout-stage rollout status deployment/checkout-api --timeout=90s
```

Run one forwarding command in each of two terminals and leave both running. Port forwarding gives your local machine a path through Kubernetes to a selected Pod. It is not a test of how Pods reach a Service over the cluster network.

```bash
kubectl -n checkout-dev port-forward service/checkout-api 18080:80
```

```bash
kubectl -n checkout-stage port-forward service/checkout-api 18081:80
```

```bash
curl --fail --silent --show-error http://127.0.0.1:18080/banner
curl --fail --silent --show-error http://127.0.0.1:18081/banner
```

The first response should be `checkout-dev`; the second should be `checkout-stage`. If a banner is wrong, read the `banner` key in the ConfigMap for that namespace and check whether the Pods were replaced after the last change. If the rollout never completed, inspect namespaced Pod and ReplicaSet events before debugging the Java handler. A denied Pod creation and an application returning the wrong value are different failures at different points in the chain.

**Key points**
- Verify both namespaces explicitly, even when object names and labels match.
- Check the running application as well as the stored configuration.
- Use namespaces for object separation and scoped policy, not as a substitute for complete isolation.
