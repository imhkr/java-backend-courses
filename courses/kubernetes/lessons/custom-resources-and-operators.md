# Custom Resources and Operators

At 02:00, an on-call engineer starts a Java invoice worker for a new billing queue. She copies a Deployment, changes three fields, and waits for it to become ready. The next morning, someone scales the worker directly. The ticket still says two replicas; the cluster now runs five. Neither tells the next engineer what should happen if the worker disappears.

The team replaces the ticket and copied Deployment with an `InvoiceWorker` object in Kubernetes. It is a *custom resource*: an instance of an API type the team adds to the cluster. A request for two replicas now lives in an object that the team can inspect, review, and change like any other Kubernetes object.

The object alone does not start anything. A *controller* is a program that reads what was requested, checks what exists, and takes steps to close the gap. The team runs a controller that translates each `InvoiceWorker` into a Deployment and reports whether that Deployment has made the requested replicas available.

When someone deletes the Deployment, the controller recreates it. When a new image fails to start, the request still exists, but its status no longer claims that the new version is ready. The engineer can tell the difference between “Kubernetes accepted the request” and “the worker is available.”

**An operator is a Kubernetes controller that uses domain-specific knowledge to turn requests, usually expressed as custom resources, into repeatable operational actions.**

## Start With the API Contract

A `CustomResourceDefinition`, or CRD, registers a new API type. It gives Kubernetes the type's group, version, names, scope, and schema. A schema describes which fields the API accepts and how it validates them. The CRD below does not contain a program. Once it is installed, the API server can accept an `InvoiceWorker` even when no operator is running.

Split the object into `spec`, the state the user requests, and `status`, the state the controller reports. This is also an ownership boundary: users and deployment pipelines write `spec`; the operator writes `status` through the `/status` endpoint. The `generation` field identifies revisions of the desired state. The operator copies the generation it evaluated into `status.observedGeneration`, so a reader can spot a report left over from an earlier request.

```mermaid
flowchart LR
    CRD["CRD"] --> API["InvoiceWorker API"]
    User["Application team"] --> API
    API --> Spec["Stored spec"]
    Spec --> Operator["Invoice operator"]
    Operator --> Workload["Deployment"]
    Workload --> Operator
    Operator --> Status["Stored status"]
```

1. The **CRD** registers the **InvoiceWorker API**, including the fields that the server can validate.
2. The **Application team** submits an object through the **InvoiceWorker API**. If accepted, its request becomes the **Stored spec**.
3. The **Invoice operator** reads the **Stored spec** and creates or updates the **Deployment** that runs the Java worker.
4. The **Deployment** reports rollout progress. The **Invoice operator** reads that report and writes its own assessment as **Stored status** on the custom resource.

Save the definition as `invoiceworker-crd.yaml`. This API is namespaced: each request belongs to a namespace, and the operator creates its Deployment in that same namespace. The field limits are part of the contract, not proof that the cluster has enough capacity to honor a request.

```yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: invoiceworkers.billing.example.com
spec:
  group: billing.example.com
  scope: Namespaced
  names:
    plural: invoiceworkers
    singular: invoiceworker
    kind: InvoiceWorker
  versions:
    - name: v1
      served: true
      storage: true
      subresources:
        status: {}
      schema:
        openAPIV3Schema:
          type: object
          required:
            - spec
          properties:
            spec:
              type: object
              required:
                - image
                - queue
                - replicas
              properties:
                image:
                  type: string
                  minLength: 1
                queue:
                  type: string
                  minLength: 1
                replicas:
                  type: integer
                  minimum: 1
                  maximum: 20
            status:
              type: object
              properties:
                observedGeneration:
                  type: integer
                  format: int64
                ready:
                  type: boolean
                reason:
                  type: string
```

`served: true` exposes this version to clients. `storage: true` selects the version used for new writes to storage. A single version is enough here. When you add another version later, treat conversion and stored-object migration as separate work: changing the storage version does not rewrite existing objects.

The schema rejects a request for zero replicas, but it cannot tell whether the image exists or whether a worker can reach its queue. Those are runtime observations. In this lesson, the Java worker reads `INVOICE_QUEUE` from its environment, and the operator-managed Deployment uses the worker's `/readyz` HTTP endpoint on port `8080`. That endpoint is a contract with your Java application, not one Kubernetes adds for you.

**Key points**
- A CRD registers an API; it does not implement behavior.
- Put requests in `spec` and observations in `status`.
- A readiness report is current only when its observed generation matches the request.

## Write a Reconciliation Contract

*Reconciliation* means reading current state and taking the next safe step toward desired state. Design it to be *idempotent*: repeating it for the same state should not create extra workloads or repeat work that is already complete. For this example, one `InvoiceWorker` maps to one Deployment with a stable name, the same namespace, and an owner reference that identifies the parent by its unique identifier, or UID.

Give the operator a dedicated service account, the identity a process uses when it calls the Kubernetes API. This example watches only the `billing` namespace. The permissions below let it read inputs, write status, and manage Deployments there. It cannot write an `InvoiceWorker` spec. The cluster installer, not the operator, installs the cluster-scoped CRD.

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: billing
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: invoice-operator
  namespace: billing
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: invoice-operator
  namespace: billing
rules:
  - apiGroups: ["billing.example.com"]
    resources: ["invoiceworkers"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["billing.example.com"]
    resources: ["invoiceworkers/status"]
    verbs: ["patch", "update"]
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["get", "list", "watch", "create", "patch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: invoice-operator
  namespace: billing
subjects:
  - kind: ServiceAccount
    name: invoice-operator
    namespace: billing
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: invoice-operator
```

Save that file as `invoice-operator-access.yaml`. Configure the operator's own Pod with `serviceAccountName: invoice-operator` in `billing`. This lesson provides the operator's API contract and a compilable Java decision function, not a packaged controller. A running implementation still needs Kubernetes client code for reads, watches, writes, and retries.

```mermaid
flowchart TD
    Read["Read parent and child"] --> Parent{"Parent active"}
    Parent -->|No| Stop["Stop work"]
    Parent -->|Yes| Owner{"Child ownership matches if present"}
    Owner -->|No| Conflict["Report name conflict"]
    Owner -->|Yes| Deleting{"Child is being deleted"}
    Deleting -->|Yes| WaitDelete["Report pending and wait for removal"]
    Deleting -->|No| Match{"Child exists and spec matches"}
    Match -->|No| Apply["Create or patch child"]
    Apply --> Pending["Report pending and recheck"]
    Match -->|Yes| Observe["Report observed rollout"]
```

1. **Read parent and child** fetches the `InvoiceWorker` and its expected Deployment. **Parent active** checks whether the parent exists and is not being deleted. If not, **Stop work** prevents recreation during teardown.
2. For an active parent, **Child ownership matches if present** compares the child’s controller owner reference with the parent UID. A missing child passes this check. An existing child owned by someone else goes to **Report name conflict** rather than being taken over.
3. If an owned child has a `deletionTimestamp`, **Report pending and wait for removal**; do not patch it or report it ready. Otherwise, **Child exists and spec matches** compares the managed fields. If the child is absent or differs, **Create or patch child** requests the change; after the write succeeds, **Report pending and recheck** avoids claiming success before rollout.
4. If the child already matches, **Report observed rollout** evaluates the Deployment's status. A matching Deployment spec shows that the update was requested, not that the new Pods are available.

The tempting shortcut is to treat existence as success. That branch never repairs a changed image or replica count, and it may treat somebody else's Deployment as its own.

```java
package com.example.operator;

import java.util.Optional;

public final class ExistenceOnlyDecision {
    public enum Action {
        CREATE, DONE
    }

    private ExistenceOnlyDecision() {
    }

    public static Action decide(Optional<String> deploymentOwnerUid) {
        return deploymentOwnerUid.isPresent()
                ? Action.DONE // An existing child can have the wrong owner or spec.
                : Action.CREATE;
    }
}
```

Instead, compare the desired fields and judge readiness against the Deployment's own generation. Keep that logic separate from network calls so you can test an absent child, a reused name, and a rollout without starting a cluster.

```java
package com.example.operator;

import java.util.Optional;

public final class InvoiceWorkerDecision {
    public record Desired(String image, String queue, int replicas) {
    }

    public record Parent(String uid, long generation, boolean deleting, Desired spec) {
    }

    public record Child(
            String controllerUid,
            boolean deleting,
            Desired spec,
            long generation,
            long observedGeneration,
            int totalReplicas,
            int updatedReplicas,
            int availableReplicas) {
    }

    public record Report(long observedGeneration, boolean ready, String reason) {
    }

    public enum Action {
        STOP, CREATE, PATCH, REPORT
    }

    public record Decision(Action action, Optional<Report> report) {
    }

    private InvoiceWorkerDecision() {
    }

    public static Decision decide(Optional<Parent> parent, Optional<Child> child) {
        if (parent.isEmpty() || parent.orElseThrow().deleting()) {
            return new Decision(Action.STOP, Optional.empty());
        }

        Parent current = parent.orElseThrow();
        if (child.isEmpty()) {
            return report(current, Action.CREATE, false, "DeploymentMissing");
        }

        Child deployment = child.orElseThrow();
        if (!current.uid().equals(deployment.controllerUid())) {
            return report(current, Action.REPORT, false, "NameConflict");
        }
        if (deployment.deleting()) {
            return report(current, Action.REPORT, false, "DeploymentDeleting");
        }
        if (!current.spec().equals(deployment.spec())) {
            return report(current, Action.PATCH, false, "DeploymentChanged");
        }

        int replicas = current.spec().replicas();
        boolean ready = deployment.observedGeneration() == deployment.generation()
                && deployment.totalReplicas() == replicas
                && deployment.updatedReplicas() == replicas
                && deployment.availableReplicas() == replicas;
        return report(current, Action.REPORT, ready,
                ready ? "DeploymentAvailable" : "RolloutPending");
    }

    private static Decision report(
            Parent parent, Action action, boolean ready, String reason) {
        return new Decision(action,
                Optional.of(new Report(parent.generation(), ready, reason)));
    }
}
```

The adapter maps the custom spec to Deployment `spec.replicas`, the `worker` container's `image`, and its `INVOICE_QUEUE` environment variable. It creates a selector and matching Pod-template labels using the parent UID and leaves the selector unchanged for the life of the Deployment. It adds the parent as the Deployment's controller owner with `controller: true` and leaves `blockOwnerDeletion` unset; this example does not need to block foreground owner deletion. It maps the child's `metadata.deletionTimestamp` to `Child.deleting`. When reading status, the adapter maps absent counts to zero and reads `status.replicas`, `status.updatedReplicas`, and `status.availableReplicas` separately. It also verifies that the owner reference is for the expected kind and is marked as the controller reference before passing its UID to the decision function.

For a create or patch decision, perform the write before publishing the pending report. If the write fails, retry or report the actual failure; do not publish a report that implies the write succeeded. Before updating status, verify that the parent still has the UID and generation you evaluated and is not being deleted. Make the status write conditional on that read's `resourceVersion`. If a check or precondition fails, reconcile again instead of attaching an old result to changed state.

**Key points**
- Reconcile the state you read, not the event that woke you.
- Check ownership before touching an object with the expected name.
- Test desired state and observed rollout separately.

## Under the Hood

The API server persists the request as part of the API write. The operator reconciles the stored request asynchronously, outside that write path. The API server does not call your Java reconciliation code as part of `kubectl apply`. A cluster can accept hundreds of requests while your operator is offline; none of those API responses prove that a worker has started.

```mermaid
sequenceDiagram
    participant CLI as kubectl
    participant API as API server
    participant DB as etcd
    participant Op as Invoice operator
    participant Dep as Deployment controller
    Op->>API: List InvoiceWorkers and Deployments
    API-->>Op: Return lists and their resource versions
    Op->>API: Watch each resource from its list version
    Dep->>API: Watch Deployments
    CLI->>API: Apply InvoiceWorker with a change
    API->>DB: Persist accepted change
    DB-->>API: Confirm write
    par Apply response
        API-->>CLI: Return accepted object
    and Watch notification
        API-->>Op: Deliver InvoiceWorker event
    end
    Op->>Op: Update cache, enqueue key, and reconcile
    Op->>API: Create or patch Deployment
    API->>DB: Persist Deployment write
    DB-->>API: Confirm write
    API-->>Dep: Deliver Deployment event
    Dep->>Dep: Reconcile rollout through ReplicaSets
    Dep->>API: Update Deployment status
    API->>DB: Persist Deployment status
    DB-->>API: Confirm write
    API-->>Op: Deliver Deployment status event
    Op->>Op: Update cache, enqueue parent key, and reconcile
    Op->>API: Patch InvoiceWorker /status
    API->>DB: Persist InvoiceWorker status
```

1. At startup, the **Invoice operator** asks the **API server** for the current objects and watches for changes. The list supplies the initial state, including requests written while the operator was down.
2. **kubectl** sends the `InvoiceWorker` request to the **API server**. The server authenticates the caller, checks authorization, and applies the custom resource's schema and applicable admission rules. Admission is the server's set of checks and mutations before it persists a request.
3. The **API server** stores the object in **etcd**, the cluster's backing data store. **etcd** confirms the write, and the **API server** returns the accepted object to **kubectl**.
4. The **API server** delivers the change on the watch stream. The operator's informer or equivalent processes the event into its local cache, then an event handler queues the namespace and name for reconciliation. The apply response and watch delivery have no guaranteed relative order.
5. The **Invoice operator** creates or patches the Deployment through the **API server**. The **Deployment controller** receives the change and reconciles the rollout. It manages ReplicaSets, which in turn manage Pods, and writes Deployment status through the API. The intervening controllers are not drawn.
6. The **API server** delivers the persisted Deployment status change to the **Invoice operator**. On its next pass, the operator checks the parent and child state available to it and conditionally patches `InvoiceWorker` through `/status` if its report changed. The API server persists the accepted status change.

### Startup: Build a View, Then Watch for Changes

In Kubernetes' Go client library, `client-go`, a `SharedIndexInformer` is a concrete example of the cache-and-watch machinery. It uses a `Reflector` to obtain initial state and watch for changes, an internal queue to buffer events for processing, and an `Indexer` to store objects for lookup by key or index. Those are Go library types, not Java APIs. A Java adapter can use the same design without copying the implementation or its class names.

The list gives the operator a `resourceVersion`, an opaque server value used to mark a point in the history of objects. A watch starting from the list's version can continue from that point rather than guessing what changed between the startup read and watch registration. Start reconcile workers after the initial parent and child caches are populated. Otherwise a cache that is merely empty because it is still loading can look like a cluster with no Deployments.

The watch stream can close. If the operator can still resume from its last version, it restarts the watch. If the API server can no longer supply history from that version, it must list again and rebuild its view. Do not compare resource versions by converting them to numbers, and do not treat one as a substitute for `generation`: they answer different questions. The former supports API concurrency and watch progress; the latter lets a status reader identify the spec revision being reported.

### Runtime: Queue Keys, Not Commands

The watch and cache pipeline should not wait for a rollout. After the cache processes a change, an event handler enqueues a key such as `billing/invoice-eu`. Reconcile workers take keys from a work queue and use the latest state available to them. For the Java implementation, keep a bounded number of worker threads, allow only one worker at a time to process any given key, and schedule another pass if that key becomes dirty during processing. A dirty key is one that received another notification while a worker was already handling it.

Parent changes enqueue the parent directly. Deployment changes enqueue the owner, including when a Deployment is deleted. A name-conflict case also needs a delayed recheck or a way to map the conflicting child's deletion back to the waiting parent, because the conflicting child has no matching owner reference. Coalescing repeated notifications is safe because the queue means “check this object again,” not “replay this update exactly once.”

Caches can lag API writes. If a create returns `AlreadyExists`, read the Deployment and check its ownership rather than treating the error as proof that your earlier attempt succeeded. For changes that depend on the identity or version you read, use write preconditions; for example, a JSON Patch can test `metadata.uid` and `metadata.resourceVersion` before changing fields. If the resource changed or the precondition fails, fetch current state and recalculate the patch. Use the same principle for a parent status write: do not overwrite a newer report with a result from an older read.

### See It Yourself

After installing the CRD, starting a controller that implements the contract, and applying the `invoice-eu.yaml` request from Putting It All Together, open two terminals. In the first, list and watch the parent to see its generation and report. In the second, watch its Deployment to see replica counts. Use a disposable request named `invoice-eu`; the patch asks for three replicas without modifying the child directly.

```bash
kubectl get invoiceworkers -n billing invoice-eu --watch \
  -o 'custom-columns=NAME:.metadata.name,GEN:.metadata.generation,SEEN:.status.observedGeneration,READY:.status.ready,REASON:.status.reason'

kubectl get deployment -n billing invoice-eu --watch \
  -o 'custom-columns=NAME:.metadata.name,WANTED:.spec.replicas,UPDATED:.status.updatedReplicas,AVAILABLE:.status.availableReplicas'
```

```bash
kubectl patch invoiceworkers -n billing invoice-eu --type=merge \
  -p '{"spec":{"replicas":3}}'
```

The parent watch can show `GEN` ahead of `SEEN` after the spec write. The child watch can show `WANTED` equal to `3` while `AVAILABLE` still reflects the earlier rollout. A current ready report requires both the new parent generation and the Deployment checks in the decision function. A fast controller or rollout can make a transient state hard to catch; a watch is useful for seeing progress, not for proving that every intermediate state was displayed.

**Key points**
- API acceptance, Deployment updates, and Pod availability are separate milestones.
- A list seeds the cache; watches and relists keep that view useful.
- Queue keys, serialize work per key, and protect writes against stale reads.

## Design for Failure and Load

The expensive part of an operator is rarely comparing three fields. It is reading, writing, and retrying across a shared API server. If 500 workers become unavailable together and the operator writes the same status on every reconcile, each status update can generate another watch notification. The operator spends its time reporting the same problem and makes it harder for other controllers to clear their queues.

```mermaid
flowchart TD
    Attempt["Reconcile attempt"] --> Result{"Result"}
    Result -->|No change| Quiet["Skip write and wait"]
    Result -->|Temporary failure| Backoff["Requeue with backoff"]
    Result -->|Blocked by input or ownership| Report["Report reason once"]
    Report --> Wait["Wait for change or slow recheck"]
    Result -->|Change accepted| Watch["Watch for confirmation"]
```

1. A **Reconcile attempt** reaches **Result** after it compares the objects and, if needed, tries a write.
2. With **No change**, **Skip write and wait** avoids producing a new API event. A later parent or child change can wake the operator again.
3. A **Temporary failure**, such as API throttling, goes to **Requeue with backoff**. Backoff increases the delay between retries instead of repeatedly making the same request.
4. If **Blocked by input or ownership**, **Report reason once** records a stable explanation. Then **Wait for change or slow recheck** gives the user or cluster time to remove the blocker without a tight retry loop.
5. With **Change accepted**, **Watch for confirmation** waits for evidence that the change took effect. For a Deployment, that means observing rollout status, not rereading a successful HTTP response.

### Limit the Work You Generate

Do not write status simply because a worker ran. Compare the desired report with the stored report, and omit the patch if they match. Including a fresh timestamp on every pass defeats that comparison. For a richer public API, prefer conditions: named observations with a state and reason. Keep a condition's transition time stable until its state actually transitions.

Bound concurrent reconciles and enforce a client request budget. Back off on transient failures, add a random amount of delay so many retries do not all fire together, and keep retry delays per key so a broken resource does not block healthy ones. Track queue depth, age of queued work, reconcile duration, API errors, and time since the last successful reconciliation. Increasing concurrency is the wrong first move when the API server is already throttling your client.

### Give Deletion an Owner

A Deployment owned by an `InvoiceWorker` can be removed by Kubernetes garbage collection, which deletes dependent objects when their owner is gone. The owner reference on the Deployment must identify the correct resource and UID. Do not add custom deletion handling merely to clean up this child.

An external queue is different. If the operator creates one and must clean it up before the parent disappears, add a *finalizer*: a key on the parent that prevents deletion from completing until a controller removes it. Persist the finalizer before creating the external resource. When the parent has a `deletionTimestamp`, stop provisioning, run repeatable cleanup, and remove only your finalizer once cleanup succeeds. Do not use a finalizer when the queue is supplied and owned by the application team, as it is here.

The following is the wrong routine response to a stuck deletion. It removes **all** finalizers and can leave external resources behind.

```bash
# Do not use as routine recovery: this clears every finalizer.
kubectl patch invoiceworkers -n billing invoice-eu --type=merge \
  -p '{"metadata":{"finalizers":[]}}'
```

Start by inspecting the parent and the operator. Fix missing permissions, restore the operator, or fix the external dependency so cleanup can complete. If cleanup must be performed manually, confirm it finished before removing the specific finalizer that is holding deletion.

```bash
kubectl get invoiceworkers -n billing invoice-eu -o yaml
kubectl logs -n billing deployment/invoice-operator --since=20m
kubectl auth can-i --as=system:serviceaccount:billing:invoice-operator \
  patch invoiceworkers.billing.example.com --subresource=status -n billing
```

The log command assumes your operator Deployment is named `invoice-operator`. Run the impersonation check as a caller permitted to impersonate that service account. It tests authorization to patch status, not whether the operator can reach an external service.

**Key points**
- Skip unchanged writes; repeated status updates can keep an operator busy doing nothing.
- Retry temporary failures with bounded work and increasing delays.
- Use owner references for Kubernetes children and finalizers only for cleanup that must finish before deletion.

## What an Operator Is NOT

```mermaid
flowchart TD
    Need["Operational need"] --> Choice{"What must keep happening"}
    Choice -->|Install a fixed template| Chart["Helm chart"]
    Choice -->|Run one bounded task| Job["Job"]
    Choice -->|Keep a domain object correct| Operator["Operator"]
```

1. Start with the **Operational need**. **What must keep happening** asks what is required after the first API write.
2. **Install a fixed template** points to a **Helm chart** when packaging and rendering standard objects is the missing piece.
3. **Run one bounded task** points to a **Job** when the cluster needs to run a task to completion.
4. **Keep a domain object correct** points to an **Operator** when ongoing, domain-specific decisions are needed, such as repairing a missing child and reporting whether its rollout matches the current request.

### Not a Helm Chart

A chart can install a Deployment and its configuration. It can also install an operator. But packaging and installing resources does not implement invoice-specific decisions about an object after installation. If a few template values are all the application team needs and the Deployment controller already handles the rest, ship the chart instead. An operator adds another release, API contract, and component to debug.

### Not a One-Shot Job

A Job runs work to completion, such as invoking a Java command that backfills last month's invoice records. An operator can create a Job when a domain object calls for one, but the Job still owns task execution. Keep the work itself out of the reconcile function: if a controller loses its queue state or restarts after submitting a task, it must be able to read the Job and continue without blindly submitting a second one.

### Not a Second Source of Truth

A GitOps controller can apply the `InvoiceWorker` specs stored in Git. The invoice operator owns the child fields derived from those specs. If Git also declares the same Deployment with different values, the two controllers can fight: one writes two replicas, the other restores five. The same problem occurs if you attach an autoscaler that writes `spec.replicas` while your operator insists on its own count. Assign a single writer to each field or redesign the contract so the controllers manage different fields.

**Key points**
- Use a chart to package predictable resources and a Job to run bounded work.
- Add an operator only when ongoing domain decisions justify another controller.
- Decide which controller owns each field before deploying them together.

## Putting It All Together

Try the lifecycle in a disposable namespace. The CRD is cluster-wide even though its objects are namespaced, so use a development cluster where you are allowed to install it. The worker image below is an example reference; replace it with a pullable build of your Java worker that serves `/readyz` on port `8080`.

```mermaid
flowchart LR
    Install["Install API and access"] --> Submit["Submit InvoiceWorker"]
    Submit --> Observe["Compare generations and readiness"]
    Observe --> Remove["Delete child Deployment"]
    Remove --> Repair["Observe recreated child"]
    Repair --> Cleanup["Delete parent"]
```

1. **Install API and access** registers the type and grants the dedicated service account its namespaced permissions. Deploy the operator implementation separately and let it populate its initial caches.
2. **Submit InvoiceWorker** stores the request for a Java worker. The operator translates that request into a Deployment.
3. **Compare generations and readiness** verifies that the report refers to the current spec and that the child has the requested replicas available.
4. **Delete child Deployment** deliberately removes the managed Deployment in the disposable environment to test drift repair.
5. **Observe recreated child** verifies that the Deployment comes back under the same name with a new UID and the correct parent owner reference.
6. **Delete parent** removes the request and verifies that garbage collection removes the dependent Deployment. The operator should not recreate it without an active parent.

Save the request as `invoice-eu.yaml`. Install the API and access, then start your controller build before expecting a Deployment to appear.

```yaml
apiVersion: billing.example.com/v1
kind: InvoiceWorker
metadata:
  name: invoice-eu
  namespace: billing
spec:
  image: registry.example.com/billing/invoice-worker:1.4.2
  queue: invoices-eu
  replicas: 2
```

```bash
kubectl apply -f invoiceworker-crd.yaml
kubectl wait --for=condition=Established --timeout=60s \
  crd/invoiceworkers.billing.example.com
kubectl apply -f invoice-operator-access.yaml
kubectl apply -f invoice-eu.yaml

kubectl get invoiceworkers -n billing invoice-eu -o yaml
kubectl get deployment -n billing invoice-eu \
  -o jsonpath='{.metadata.uid}{"\n"}{.metadata.ownerReferences}{"\n"}'
```

After you see a current ready report, delete only the child. Watch it return, then delete the parent. Do not turn deleting the CRD into a shortcut for deleting the test instance: removing the definition removes the API type and its stored instances, not just this request.

```bash
kubectl delete deployment -n billing invoice-eu
kubectl get deployments -n billing --watch
# After the replacement is visible, stop the watch and remove the request.
kubectl delete invoiceworkers -n billing invoice-eu
kubectl wait --for=delete --timeout=60s deployment/invoice-eu -n billing
kubectl get deployments -n billing
```

A passing repair test proves more than a passing installation. It shows that the controller can recover from state it did not create in its current process. Before adopting the API, also test an image that cannot start, a child owned by someone else, an operator restart during rollout, and a spec update while the operator is offline. In each case, ask whether the object gives the on-call engineer an honest answer about what was requested, what was observed, and what must happen next.

**Key points**
- Verify both initial creation and repair after drift.
- Test stalled rollouts, ownership conflicts, and restarts before relying on the operator.
- A useful custom API tells the on-call engineer which request the operator evaluated and what still blocks it.
