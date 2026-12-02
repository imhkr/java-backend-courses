# kubectl and Declarative YAML

On Monday, you deploy a Java price service. Its release notes say to run a `kubectl` command that starts two copies. On Tuesday, someone reduces it to one copy during an incident. On Wednesday, you need to set up a second environment. The command in the release notes tells you what happened on Monday, not what should happen now.

On Wednesday, you put the service’s configuration in a YAML file. YAML is a text format for structured data; a Kubernetes file that describes a resource is called a *manifest*. The manifest names the service’s workload, identifies its packaged Java application, and says to run two copies.

Your teammate reviews a one-line change from two copies to three. Before applying it, you ask Kubernetes what would change. After applying it, you check separately whether the third copy is actually ready. Those are two different checks: the cluster may accept the new configuration before the application can run it.

Now the team has a file that answers “What do we want?”, a command that submits it, and a way to tell whether the cluster got there.

**Declarative Kubernetes configuration means describing the state you want in a manifest and letting Kubernetes work to make the running system match it.**

## Describe What Should Run

`kubectl` is a command-line client: it sends requests to the Kubernetes API, the interface through which you read and change cluster resources. It does not start your Java process itself. The first question to ask before using it is not “Which command starts this?” but “Which resource describes what I want running?”

For this lesson, that resource is a *Deployment*: a Kubernetes object that manages copies of an application. Each copy runs in a *Pod*, the unit Kubernetes assigns to a machine. The Pod contains a *container*, an isolated running process with its application files packaged in an *image*. A *replica* is one copy of the Pod. Our Deployment asks for two replicas of a Spring Boot price service.

```mermaid
flowchart LR
    Manifest["Manifest"] -->|"submit"| API["Kubernetes API"]
    API -->|"record desired state"| Deployment["Price API Deployment"]
    Deployment -->|"manage two replicas"| Pods["Price API Pods"]
```
1. The **Manifest** says which image to run and how many copies to keep. You can review those settings without connecting to a cluster.
2. The **Kubernetes API** receives the submitted configuration and checks whether the request is allowed and the resulting object is valid.
3. The **Price API Deployment** records the desired configuration. It is the object you change when you want a different image or replica count.
4. The **Price API Pods** are the running copies the Deployment manages indirectly. If a Pod disappears, the cluster can replace it without another `kubectl` command.

### Read the manifest from the outside in

Save the following as `deployment.yaml`. The example assumes you have built a Spring Boot image for the price service and published it to a registry, a server that stores container images. Replace `registry.example.com/pricing/price-api:1.4.0` with an image your cluster can pull. The example application listens on port `8080`; the manifest does not configure Spring Boot’s listening port.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: price-api
spec:
  replicas: 2
  selector:
    matchLabels:
      app: price-api
  template:
    metadata:
      labels:
        app: price-api
    spec:
      containers:
        - name: price-api
          image: registry.example.com/pricing/price-api:1.4.0
          ports:
            - name: http
              containerPort: 8080
```

`apiVersion` and `kind` tell the API which resource type you are submitting. `metadata.name` identifies this particular Deployment within its *namespace*, a named scope for resources. This file leaves the namespace out so you can supply it explicitly in your commands. `spec` is the requested configuration: `replicas: 2` asks for two copies, and `template` describes what each copy should contain.

A *label* is a key-value tag on an object. A *selector* is a rule that matches labels. The Deployment’s `selector` matches `app: price-api`, so the same label must be present in the Pod template. Treat that selector as part of the Deployment’s identity: you cannot change it on an existing `apps/v1` Deployment. To try a different Java release, change `image`, not the selector.

`containerPort: 8080` documents the port the app expects to use. It does not make the Java process listen, publish that port outside the cluster, or prove that the app can answer an HTTP request. This manifest is enough to practice submitting and observing a workload without setting up networking for it.

**Key points**
- A manifest records what should run, not a sequence of startup commands.
- The Deployment’s Pod template defines each copy of the Java application.
- Match the selector to the Pod template’s labels; change the image to ship a release.

## Preview, Apply, and Check

A *context* is a named entry in `kubectl`’s configuration. It selects a cluster and a user entry for credentials, and it can supply a default namespace. That configuration is commonly called *kubeconfig*. A command with the right filename and the wrong context can make a perfectly valid change in the wrong cluster.

Use a practice cluster and an existing namespace where you have permission to manage Deployments and inspect Pods. The examples use `training` and `pricing-dev`; replace them with your context and namespace. Start by checking where the commands will go.

```bash
kubectl config current-context
kubectl config get-contexts training
kubectl --context=training get namespace pricing-dev
```

The namespace lookup requires permission to read namespaces. If your practice permissions are limited to resources inside `pricing-dev`, get the context and namespace from your instructor or platform team instead of assuming a forbidden lookup means the namespace is missing.

```mermaid
flowchart LR
    Target["Context and namespace"] --> Preview["Server preview"]
    Preview --> Review["Review diff"]
    Review --> Apply["Apply manifest"]
    Apply --> Check["Check Deployment and Pods"]
```
1. **Context and namespace** identify the destination. Use both explicitly so a change to your terminal’s defaults cannot redirect these commands.
2. **Server preview** asks the API to process the proposed request without saving the object. It can catch problems that reading the YAML alone cannot.
3. **Review diff** compares the current object with the proposed result. Check that the changes match what you meant to deploy.
4. **Apply manifest** submits the change for persistence. A successful response tells you the API accepted it, not that the app is serving.
5. **Check Deployment and Pods** reads the observed state. This is where you find out whether Kubernetes could start the requested copies.

```bash
kubectl --context=training -n pricing-dev apply --server-side \
  --field-manager=pricing-course --dry-run=server -f deployment.yaml

kubectl --context=training -n pricing-dev diff --server-side \
  --field-manager=pricing-course -f deployment.yaml
```

`-f` points to the manifest. `--server-side` selects *Server-Side Apply*, in which the API server merges the supplied fields into the live object and tracks who manages those fields. A *field manager* is a name the server uses for that tracking, not a user identity or a permission grant. Use the same field-manager name for previews and real applies so the preview tests the same ownership rules.

`--dry-run=server` asks for server-side processing without persisting the result. `diff` shows the change rather than submitting it. On a first deployment, expect an addition; on an image change, inspect the image field; on a replica change, look for `spec.replicas`. `kubectl diff` exits with status `0` for no differences, `1` for differences, and a value greater than `1` for an error. If you script it, do not let `set -e` turn an expected diff into an unexplained failure.

After reviewing the result, run the apply and give the Deployment a bounded amount of time to finish updating. A *rollout* is the process of bringing the Deployment’s Pods into line with its requested configuration.

```bash
kubectl --context=training -n pricing-dev apply --server-side \
  --field-manager=pricing-course -f deployment.yaml

kubectl --context=training -n pricing-dev get deployment price-api
kubectl --context=training -n pricing-dev rollout status \
  deployment/price-api --timeout=120s
kubectl --context=training -n pricing-dev get pods -l app=price-api
```

`get deployment` reads one object. `rollout status` waits for the Deployment to report progress or completion; `--timeout=120s` limits how long the command waits, not how long the cluster keeps trying. `get pods -l app=price-api` lists Pods with that label. A successful rollout is still not an endpoint test. In particular, this manifest has no application-level check that asks Spring Boot whether it is ready to serve traffic.

**Key points**
- Name the context and namespace explicitly before changing a cluster.
- Preview and apply with the same field manager.
- Check rollout status separately from the apply result.
- A diff with exit status `1` reports changes, not a command error.

## Under the Hood

The line `kubectl apply --server-side -f deployment.yaml` starts a request to change an API object. Making that object real takes a second process called *reconciliation*: a controller reads desired and observed state, then takes actions to bring them closer together. A *controller* is a loop that repeats that comparison. The built-in Deployment and ReplicaSet controllers run as part of the control plane. The *control plane* is the set of components that manages the cluster.

The Deployment controller does not create Pods directly. It manages a *ReplicaSet*, an object whose controller maintains a requested count of matching Pods. The *scheduler* chooses a machine, called a *node*, for each unscheduled Pod. The *kubelet* is the agent on a node that asks the *container runtime* to start containers assigned there. Those components act on persisted objects; they do not need `kubectl` to stay connected.

```mermaid
sequenceDiagram
    participant CLI as kubectl
    participant API as API server
    participant DB as etcd
    participant CTRL as Controllers
    participant NODE as Scheduler and kubelet
    CLI->>API: Discover resource endpoint
    API-->>CLI: Return API resource mapping
    CLI->>API: PATCH the Deployment
    API->>DB: Persist accepted object
    DB-->>API: Confirm write
    API-->>CLI: Return saved Deployment
    API-->>CTRL: Deliver Deployment change
    CTRL->>API: Request ReplicaSet and Pods
    API-->>NODE: Deliver Pod changes
    NODE->>API: Record placement and status
    API-->>CTRL: Deliver Pod status
    CTRL->>API: Update workload status
```
1. **kubectl** uses API discovery to map `apps/v1` and `Deployment` to a resource endpoint. The **API server** supplies that mapping; kubectl can reuse cached discovery data instead of fetching it on every invocation.
2. **kubectl** sends an HTTP `PATCH` request carrying the desired fields. An apply patch can create the Deployment if it is absent or update it if it already exists.
3. The **API server** checks the request and persists the accepted object in **etcd**, the cluster’s backing key-value store. **etcd** confirms the write, and the **API server** returns the saved Deployment to **kubectl**. That response does not wait for a Java process.
4. The **API server** delivers the Deployment change to the **Controllers** through a *watch*, an API stream of resource changes. The response to kubectl and the notification to controllers are separate; the diagram shows the two paths, not a guarantee about which recipient sees the change first.
5. If the change calls for more Pods, the **Deployment controller** creates or scales a ReplicaSet through the **API server**. The **ReplicaSet controller** observes the ReplicaSet and sends separate requests to create any missing Pods.
6. The **API server** delivers Pod changes to the **Scheduler and kubelet**. The scheduler records a placement through the API; the chosen node’s kubelet sees that assignment, starts the container through its runtime, and reports Pod status.
7. The **API server** delivers Pod status changes to the **Controllers**. They use the new observations to update ReplicaSet and Deployment status through the API. Those are the workload observations you can read with kubectl.

### What happens during the apply request

A fresh `kubectl` invocation reads its configuration and the local file. The manifest becomes a structured object in the client; YAML indentation defines which values belong under `metadata`, `spec`, and `template`. For this example, the Deployment endpoint is `/apis/apps/v1/namespaces/pricing-dev/deployments/price-api`. The route matters: putting a resource name in a file does not tell kubectl which cluster or namespace you meant.

The API server authenticates the caller and authorizes the operation. *Authentication* establishes who is calling; *authorization* checks whether that caller may act on the resource. The server also processes the proposed change under its admission and validation rules. *Admission* is where cluster policy can inspect a proposed change, modify it where allowed, or reject it. For example, a cluster can reject an image from an unapproved registry before any Pod is started.

For Server-Side Apply, the server compares the requested fields with the existing object and its ownership records. Those records live in `metadata.managedFields`. If another manager owns a field and your apply tries to change its value, the API can reject the request as a conflict. This is different from authorization: you can have permission to change the object and still get an apply conflict.

The manifest is not a byte-for-byte replacement for the live object. The server fills in defaults, keeps fields managed elsewhere where appropriate, and maintains metadata you did not write. When a manager omits a field it previously owned, it gives up ownership; if nobody else owns that field, the field can be removed or revert to a default. That is why a small-looking YAML deletion deserves the same review as a new value.

### What happens after the request

The controllers, scheduler, and kubelets are already running when you open a terminal. Controllers normally keep local caches of objects they read from the API. They initialize those caches by listing objects, keep them up to date with watches, and queue object keys for worker goroutines, the Go runtime’s units of concurrent work. A worker handles a key by comparing the state it observes with the desired state. It does not need a separate worker for every Pod, and it does not depend on seeing every intermediate version of the YAML file.

That design lets a controller resume work after a restart. It can read the latest Deployment and ReplicaSet, count what exists, and act on the difference. It also explains a delay you will see under load: the API has saved the new replica count, but the controller’s workers, the scheduler, or the nodes have not yet caught up. A Pod may wait for a place to run or for a node to pull the image. None of that work takes place inside the `kubectl apply` process.

The object’s `spec` is the request; its `status` is the cluster’s report. For a Deployment, `metadata.generation` identifies a revision of the desired configuration and `status.observedGeneration` reports the generation the Deployment controller has observed. The observed generation catching up does not mean every replica is ready. It tells you the controller has seen that revision, not that the revision has succeeded.

### See It Yourself

In one terminal, watch the Deployment. In another, change `replicas` from `2` to `3` in `deployment.yaml` and run the same apply command with `-v=6`. This verbosity level lets you see HTTP request activity from `kubectl`; it does not expose the controller’s internal call stack.

```bash
kubectl --context=training -n pricing-dev get deployment price-api --watch
```

```bash
kubectl --context=training -n pricing-dev -v=6 apply --server-side \
  --field-manager=pricing-course -f deployment.yaml

kubectl --context=training -n pricing-dev get deployment price-api \
  -o 'custom-columns=GEN:.metadata.generation,SEEN:.status.observedGeneration,WANTED:.spec.replicas,READY:.status.readyReplicas'

kubectl --context=training -n pricing-dev get deployment price-api \
  -o yaml --show-managed-fields
```

Compare `WANTED` with `READY`; then compare `GEN` with `SEEN`. If the image is cached and the cluster is idle, the intermediate states may pass before you query them. The watch gives you a better chance to see the updates. In the YAML output, look for `pricing-course` in `managedFields` to connect the manager you named on the command line with the fields tracked on the object.

**Key points**
- An apply request saves desired state; controllers reconcile it asynchronously.
- The Deployment controller manages ReplicaSets; the ReplicaSet controller maintains Pods.
- Server-Side Apply tracks field ownership and can reject conflicting changes.
- An observed generation and a ready replica count answer different questions.

## Change It Safely Under Load

A file in version control helps only if the team knows which process is allowed to apply it. If one person changes the replica count from a terminal while another applies a manifest from an older checkout, the cluster receives two competing instructions. Server-Side Apply can surface some ownership conflicts, but it cannot tell an old checkout from a new one when both use the same field manager.

This command is useful for a deliberate incident intervention. It is the wrong way to make a *permanent* change when the reviewed manifest is supposed to own the replica count:

```bash
# Changes the live Deployment, not the reviewed file.
kubectl --context=training -n pricing-dev scale deployment/price-api --replicas=3
```

This incident example assumes you start again with `replicas: 2` in the file and two live replicas. The scale command does not edit the file. A subsequent apply of that two-replica manifest may restore that value or encounter a field ownership conflict. To make three replicas the planned count, edit `spec.replicas` to `3`, agree on who will manage the field, and review the server-side diff before applying:

```bash
# Apply the reviewed replica count from the file.
kubectl --context=training -n pricing-dev apply --server-side \
  --field-manager=pricing-course -f deployment.yaml
kubectl --context=training -n pricing-dev rollout status \
  deployment/price-api --timeout=120s
```

If a controller adjusts replica count automatically, do not also insist on a fixed `spec.replicas` from the release manifest. Decide which process owns that field before removing it: dropping a previously managed field can change the live value. Likewise, do not add `--force-conflicts` to make an error disappear. It deliberately takes ownership of conflicting fields; use it only when you have agreed to transfer control.

```mermaid
flowchart TD
    Apply["Apply attempt"] -->|"API rejected it"| Reject["Read API error"]
    Apply -->|"API confirmed success"| Watch["Check rollout"]
    Apply -->|"no definitive API result"| Unknown["Read client error and check live state before retrying"]
    Watch -->|"not complete"| Inspect["Inspect Pods and events"]
    Watch -->|"complete"| Verify["Verify Java behavior"]
```
1. The **Apply attempt** proposes a configuration change. Distinguish a confirmed API rejection from confirmed success. If a client or connection error leaves the outcome unknown, read the error and check live state before retrying.
2. If it was rejected, **Read API error**. A bad selector, a denied permission, and a field conflict each need a different correction. Repeating the same apply does not resolve them.
3. If it was accepted, **Check rollout**. The Deployment exists, but that alone does not tell you whether its requested Pods can run.
4. If the rollout is not complete, **Inspect Pods and events**. An *event* is a report about something that happened to an object, such as a failed scheduling attempt or image pull.
5. If the rollout is complete, **Verify Java behavior**. Use an application-level check for the release; Kubernetes reporting ready replicas is not proof that your pricing endpoint returns correct data.

```bash
kubectl --context=training -n pricing-dev describe deployment price-api
kubectl --context=training -n pricing-dev get pods -l app=price-api

# Replace the value with a Pod name from the preceding command.
POD_NAME=replace-with-pod-name
kubectl --context=training -n pricing-dev describe pod "$POD_NAME"
kubectl --context=training -n pricing-dev logs "$POD_NAME" -c price-api
```

Start with `describe deployment` when there are no Pods to inspect. An accepted Deployment can still fail to create Pods if the namespace has a resource quota or a policy rejects the generated Pods. When Pods exist, `describe pod` helps distinguish a Pod that has not been scheduled from one that was scheduled but cannot pull its image. Use `logs` when the container has started and you need to see what Java printed; a container that never starts has no application logs.

Under load, more replicas are a request for more capacity, not a guarantee of it. The cluster may have no node with capacity available, and multiple starting copies can pull images and initialize the JVM at the same time. If the price service opens database connections on startup, those copies can add pressure to an already busy database. When a rollout wait times out, inspect the stage that stalled before applying again, scaling farther, or deleting Pods.

Preview also has a boundary: it checks the Deployment request without creating the real Pods. It cannot prove that a node can download the image, that capacity will be available, or that Spring Boot can reach its database. Another writer can also change the object after you preview it. Keep the time between preview and apply short, and coordinate who submits changes to a shared environment.

**Key points**
- Make permanent changes in the reviewed file, not with terminal-only edits.
- Resolve field ownership conflicts before deciding whether to take ownership.
- Inspect the first stage that failed: API request, Pod creation, scheduling, image pull, or Java startup.
- A client-side timeout stops the wait, not reconciliation.

## What Declarative YAML Is NOT

```mermaid
flowchart TD
    Apply["Apply a manifest"] -->|"describes"| State["Desired fields"]
    Apply -->|"does not schedule"| Submit["Future file submissions"]
    Apply -->|"does not guarantee"| Atomic["All-or-nothing batch"]
    Apply -->|"does not preserve"| History["Portable live export"]
```
1. **Apply a manifest** makes a request now. It describes **Desired fields** on one or more API objects.
2. It does not schedule **Future file submissions**. The cluster keeps reconciling the object it saved, not the file you may later edit.
3. It does not guarantee an **All-or-nothing batch**. When a command submits multiple objects, one can be accepted while another is rejected.
4. It does not preserve a **Portable live export**. A live object includes values and observations specific to the cluster that returned it.

### Not a Watch on Your Repository

Editing or committing `deployment.yaml` does not send anything to Kubernetes. Someone must apply the file, or a separate deployment process must do it. That is why an unchanged cluster after a successful Git push is not, by itself, evidence of a controller failure.

The same distinction applies to removal. Deleting a local file does not delete its live Deployment. For an intentional teardown, target the object you want removed; do not assume applying the remaining files also removes missing ones.

```bash
# Teardown only: this removes the live practice Deployment.
kubectl --context=training -n pricing-dev delete deployment price-api
```

### Not an All-or-Nothing Batch

`kubectl apply -f manifests/` submits objects from a directory. It is not a transaction that rolls back all successful writes if a later request fails. If a directory has two Deployment manifests, one can persist while the other is denied. Command order is not a readiness dependency either: accepting the first object does not mean its Java process has started before the next request is sent.

When one workload must be ready before the next change, express that step in your deployment process. Submit the prerequisite, wait with a timeout, and proceed only if the check succeeds. If a batch fails, inspect what was accepted before deciding whether to retry or revert.

### Not a Portable Copy of a Live Object

`kubectl get -o yaml` is a useful inspection command. Its output is not the file you should copy blindly into another cluster:

```bash
# Wrong for portable configuration: this exports the live object.
kubectl --context=training -n pricing-dev get deployment price-api \
  -o yaml > price-api-live.yaml
```

The export includes observed `status` and server-managed metadata, such as the object’s unique identifier and `resourceVersion`, a token that identifies a version of the stored object. It may also include defaults and fields added by other processes. Keep the export as a diagnostic snapshot if you need it. For deployment, keep the small authored manifest with the settings your team intends to manage.

**Key points**
- A file change has no effect until something submits it to the API.
- Applying several objects does not make them one transaction.
- Use live YAML to inspect the cluster and authored YAML to describe intent.

## Putting It All Together

Put yourself back in Wednesday’s release. The team wants to run version `1.5.0` of `price-api` without changing its replica count. You edit the image reference in `deployment.yaml`, check that the intended image exists, and review the manifest change. Then you check what the cluster would do with that exact file.

```mermaid
flowchart LR
    Edit["Edit image reference"] --> Diff["Review server diff"]
    Diff --> Apply["Apply reviewed file"]
    Apply --> Rollout["Wait for rollout"]
    Rollout --> Verify["Check price response"]
```
1. **Edit image reference** from `1.4.0` to `1.5.0`. Leave the selector and replica count alone so the release changes only what you intend.
2. **Review server diff** for `pricing-dev`. Check that the image change is expected and that no unrelated fields are changing.
3. **Apply reviewed file** with the same context, namespace, and field manager used in the preview.
4. **Wait for rollout** to see whether the Deployment brings the new Pods to the expected state within your wait budget.
5. **Check price response** with your usual application test. Verify a known price result, not just that the process answers.

For a practice cluster without an externally published endpoint, you can use *port forwarding*, a temporary connection from a port on your machine to a port on a selected Pod. If your Java app exposes `GET /prices/SKU-42`, the following checks one running copy. Run the `curl` command in a second terminal while forwarding is active. If your app uses another route, substitute a known request and check its expected result.

```bash
kubectl --context=training -n pricing-dev port-forward \
  deployment/price-api 18080:8080
```

```bash
curl --fail --show-error http://localhost:18080/prices/SKU-42
```

Port forwarding does not exercise the production network path or all replicas. It does answer a smaller, useful question: can a Java process from this Deployment serve this request? If the rollout succeeds but the answer is wrong, investigate the app or revert the image change and apply the reviewed file again. Reapplying the same broken release is not a diagnosis.

Use this loop for ordinary changes: review intent in the file, review the proposed change at the API, and verify the result on the running application. Those checks catch different failures. The file tells you what the team wants; API status tells you how far the cluster got; the application response tells you whether the release does what users need.

**Key points**
- Preview, apply, observe, and test are separate steps.
- Keep the reviewed manifest as the record of intended configuration.
- Verify the Java behavior you care about, not just the existence of Pods.
