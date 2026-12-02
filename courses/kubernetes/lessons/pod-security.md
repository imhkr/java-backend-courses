# Pod Security

The `ledger-api` team had a Java 25 Spring Boot service that passed integration tests and answered requests on port 8080. Its Deployment, the Kubernetes object that keeps a requested number of application copies running, had been stable for weeks. Nobody had asked what privileges each copy actually needed.

Then the platform team tightened the rules for `ledger`, the namespace that groups the application’s Kubernetes objects. The next Deployment update was accepted, but its new Pods never appeared. A Pod is the unit Kubernetes places on a node; it contains one or more containers that run together. The existing Pods kept serving, so the first sign of trouble was a release that stopped making progress.

The team first looked for a Java startup error. There was none: the Kubernetes API server had rejected the requests to create the replacement Pods. The image declared a non-root user, but the Pod template—the part of the Deployment that describes each new Pod—did not declare the other required controls.

The fix was to make those controls explicit and test them before the next release. The team gave Java a writable `/tmp` without making the whole container filesystem writable, then proved that Kubernetes could still create replacement Pods under the tighter rules.

**Pod Security Admission is the built-in Kubernetes API server check that evaluates Pod settings against a namespace’s chosen security rules and can reject requests that violate them.**

## Choose What the Namespace Allows

Start with a question about the workload: what access does `ledger-api` need to do its job? It needs to run Java, listen on port 8080, and write temporary files. It does not need to use the node’s network namespace, mount directories from the node, or run with the broad privileges of a privileged container. A node is the machine that runs the Pod; access to the node is a different thing from access to files and processes inside the container.

Kubernetes calls its built-in profiles the **Pod Security Standards**. `privileged` imposes no restrictions from these standards; it does not turn off other Kubernetes controls. `baseline` blocks settings that grant broad access, such as privileged containers, `hostNetwork`, or `hostPath`. `hostNetwork` lets the Pod share the node’s network namespace, and a `hostPath` volume exposes a path from the node’s filesystem. `restricted` builds on `baseline` and requires additional controls. For a Linux Pod like `ledger-api`, which does not use a user namespace, these include non-root execution and limits on process privileges. The non-root requirements can be relaxed for Pods that use a user namespace.

A profile says **what passes**. A mode says **what happens when it fails**. `enforce` rejects a Pod request that fails an applicable enforcement check. Exempt requests and certain updates, such as changing only an ordinary Pod label, skip that check. `warn` returns a warning to the API client; `kubectl` can display it without treating the request as failed. `audit` adds violation information to the API audit event, a record of the request, if the cluster’s audit configuration records and retains it. Setting `audit` does not configure a destination for those records.

```mermaid
flowchart LR
    A["Namespace labels"] --> B["Enforce"]
    A --> C["Warn"]
    A --> D["Audit"]
    B -->|Applicable check fails| E["Reject the Pod request"]
    C --> F["Notify the API client"]
    D --> G["Annotate the audit event"]
```
1. **Namespace labels** select a profile and a policy version independently for **Enforce**, **Warn**, and **Audit**. One namespace can therefore block violations of one profile while reporting violations of another.
2. **Enforce** leads to **Reject the Pod request** when an applicable enforcement check finds a violation.
3. **Warn** leads to **Notify the API client** when the warning profile finds a violation. A warning is not itself a rejection.
4. **Audit** leads to **Annotate the audit event** when the audit profile finds a violation. An operator still needs a way to retrieve the recorded event.

For an existing application namespace, a useful migration is to enforce `baseline` while checking `restricted` in the other two modes. This keeps a minimum standard in force while making the next set of violations visible. For a new namespace containing only workloads you already know pass `restricted`, there is no need to start at `baseline`.

Use this `namespace.yaml` for the migration exercise on Kubernetes 1.37:

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: ledger
  labels:
    pod-security.kubernetes.io/enforce: baseline
    pod-security.kubernetes.io/enforce-version: v1.37
    pod-security.kubernetes.io/warn: restricted
    pod-security.kubernetes.io/warn-version: v1.37
    pod-security.kubernetes.io/audit: restricted
    pod-security.kubernetes.io/audit-version: v1.37
```

The version labels select the rule set; they do not set the cluster version. Pin each mode so a control-plane upgrade does not also become an unplanned policy upgrade. Review those pins explicitly when updating the cluster. Also control who can update the Namespace object: a team that can lower its own enforcement label can change the rules its future Pods must meet.

**Key points**
- The profile determines what passes; the mode determines what happens when it fails.
- Enforce a minimum standard while using warnings and audit records to prepare for tighter rules.
- Set policy versions explicitly and restrict who can change the namespace labels.

## Give the Java Process Only What It Needs

A container image packages the application and its runtime. Set the image’s default identity to a numeric, non-root user so it starts with that identity even outside Kubernetes. Then express the same intent in the Pod template. The first setting travels with the image; the second is visible to admission, which does not pull or inspect the image.

Use an existing Java 25 Spring Boot web service that builds an executable JAR. Stage the artifact as `target/ledger-api.jar` for this `Dockerfile`. The application listens on port 8080 and writes logs to standard output; the example assumes the only local writes it needs are temporary files.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY --chmod=0444 target/ledger-api.jar /app/ledger-api.jar
USER 10001:10001
ENTRYPOINT ["java", "-Djava.io.tmpdir=/tmp", "-jar", "/app/ledger-api.jar"]
```

A **security context** is the set of Pod or container fields that describe execution settings. Use the Pod-level context for the shared user, group, and system call profile. Use the container-level context for controls that belong to that container, such as its capabilities and whether its root filesystem is writable.

```mermaid
flowchart LR
    A["Image user"] --> C["Java process"]
    B["Pod identity"] --> C
    D["Container limits"] --> C
    C --> E["Read-only container root filesystem"]
    C --> F["Writable tmp volume"]
```
1. **Image user** gives the **Java process** a non-root default even if you run the image without the Kubernetes template.
2. **Pod identity** explicitly selects the same numeric user and group for the **Java process** in Kubernetes.
3. **Container limits** remove extra privileges and prevent the **Java process** from gaining new ones when it executes another program.
4. The **Java process** reads its JAR and runtime from the **Read-only container root filesystem**. It cannot write to that root filesystem, but a writable volume mounted over one of its paths can still accept writes.
5. The **Java process** can still write to the **Writable tmp volume**, a separate filesystem mount at `/tmp`.

Replace the example image name with a registry path your cluster can pull. Use the same image reference in the other manifests in this lesson. Save this as `deployment.yaml`:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ledger-api
  namespace: ledger
spec:
  replicas: 2
  selector:
    matchLabels:
      app: ledger-api
  template:
    metadata:
      labels:
        app: ledger-api
    spec:
      nodeSelector:
        kubernetes.io/os: linux
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        runAsGroup: 10001
        fsGroup: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: ledger-api
          image: registry.example.com/course/ledger-api:1.0.0
          ports:
            - name: http
              containerPort: 8080
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          volumeMounts:
            - name: tmp
              mountPath: /tmp # Java needs this writable with a read-only root.
      volumes:
        - name: tmp
          emptyDir:
            sizeLimit: 64Mi
```

`runAsNonRoot: true` tells the node agent not to start a container as user ID zero, the Linux root user. `runAsUser: 10001` makes the intended identity unambiguous. If you omit the numeric ID and an image declares only a user name, the node agent may be unable to verify that the image user is non-root even though the Pod passed admission.

Linux **capabilities** divide privileges into separate permissions. `drop: ["ALL"]` removes the container’s default capability set; this application adds none back. `allowPrivilegeEscalation: false` sets the Linux `no_new_privs` behavior for the process, so executing a program cannot grant privileges it did not already have. These controls do different jobs: preventing a later privilege gain does not remove privileges the process starts with.

**Seccomp** filters the system calls a process can make to the Linux kernel. `RuntimeDefault` asks the container runtime to use its default profile. That is a specific choice to use the runtime’s filter, not a guarantee of an identical system call list across runtimes. Test any agent or native library you deploy with the actual runtime your nodes use.

Setting `readOnlyRootFilesystem: true` without providing writable space is a common mistake. A Spring Boot server can need temporary files during startup or request handling. Here, `emptyDir` gives each Pod its own temporary volume. `fsGroup` makes the volume available to the specified group on supported volume types such as this one. Its contents disappear when the Pod is removed; do not store ledger records there or assume the configured size is reserved node storage.

A **ServiceAccount** is a Kubernetes identity for a workload, and its token can authenticate to the Kubernetes API. This application does not call that API, so `automountServiceAccountToken: false` disables the default token mount. Neither this setting nor a read-only root filesystem is required by `restricted`. They address what this particular service does not need, rather than what the profile happens to check.

**Key points**
- Declare the non-root identity in both the image and the Pod template.
- Dropping capabilities, preventing privilege escalation, and filtering system calls address different risks.
- A read-only root filesystem needs explicit writable mounts for legitimate application writes.

## Under the Hood

The important distinction is between admitting a Deployment and admitting a Pod. One API request stores the desired workload. Later, a separate API request attempts to create each Pod. If you look only at the first response, you have not established that the second request can succeed.

```mermaid
sequenceDiagram
    participant U as kubectl
    participant A as API server
    participant C as Controllers
    participant S as Scheduler
    participant K as Kubelet
    U->>A: Apply Deployment
    A-->>U: Accept and warn if needed
    A-->>C: Publish stored Deployment
    C->>A: Create ReplicaSet
    A-->>C: Publish stored ReplicaSet
    C->>A: Create Pod
    alt Pod fails enforce
        A-->>C: Reject Pod request
    else Pod passes enforce
        A-->>C: Accept Pod request
        A-->>S: Publish unscheduled Pod
        S->>A: Bind Pod to node
        A-->>K: Publish assigned Pod
        K->>K: Ask runtime to start Java
    end
```
1. **kubectl** sends **Apply Deployment** to the **API server**. The request contains the desired Pod template, not a request to create a specific Pod.
2. The **API server** can **Accept and warn if needed**. Pod Security checks the template for warnings and audit findings, but it does not reject the Deployment itself for violating the Pod enforcement profile. Other admission rules can still reject the Deployment.
3. The **API server** uses a watch, a stream of object changes, to **Publish stored Deployment** to the **Controllers**. In this example, no ReplicaSet matches the new template, so the Deployment controller sends **Create ReplicaSet**. If one already matches, as can happen on rollback, the controller can reuse it. A ReplicaSet reconciles the requested replica count for its Pod template.
4. The **API server** can then **Publish stored ReplicaSet**. The ReplicaSet controller sees how many copies are missing and sends **Create Pod** from the template. That request comes from a controller identity, not from the person who ran `kubectl`.
5. If the **Pod fails enforce**, the **API server** responds with **Reject Pod request**. It stores no Pod for that request. The **Scheduler** has nothing to place, and Java has nothing to start.
6. If the **Pod passes enforce** and the other checks pass, the **API server** can **Accept Pod request** and **Publish unscheduled Pod**. The **Scheduler** selects a node and sends **Bind Pod to node** to save that assignment.
7. The **API server** can now **Publish assigned Pod** to the **Kubelet**, the node agent. The **Ask runtime to start Java** step means the Kubelet prepares the Pod and requests container creation and startup from the container runtime.

### What the API Server Builds and Checks

At startup, the `kube-apiserver` initializes the enabled admission plugins. The built-in `PodSecurity` plugin participates in validating admission. Its policy evaluator is built from Kubernetes’ versioned checks, not from code supplied in a Namespace label. Cluster-wide defaults and exemptions, if configured, are separate inputs to the plugin. Creating a namespace does not start another plugin or evaluator.

At request time, the API server first authenticates the caller and authorizes the requested API operation. Mutating admission can then change the submitted object before validating admission examines it. This order matters if your platform injects a helper container into Pods: validation sees the resulting Pod, not just the original template from the Deployment. Regular **init containers** are declared in `spec.initContainers` and must finish successfully before application containers start. A Kubernetes-native **sidecar** is also declared in `spec.initContainers`, but with `restartPolicy: Always`: it starts during initialization and can keep running alongside the application. Both kinds of container need compatible security settings.

The Go admission interface `ValidationInterface` defines `Validate`. For a Pod creation request, `PodSecurity` delegates to the Pod Security admission implementation. A namespace or username exemption can short-circuit the request before policy lookup. Otherwise, the implementation resolves the effective modes from the namespace labels and configured defaults. A matching `RuntimeClass` exemption also skips the policy checks. When checks are needed, the implementation calls the `policy.Evaluator`’s `EvaluatePod` method with the selected level and version, typed Pod metadata, and a `corev1.PodSpec`. That structure holds the container definitions, security contexts, volumes, and other declared settings. The evaluator is comparing fields and collecting violations, not running the container to learn what it does.

This work happens in the API server’s request goroutine, a unit of execution scheduled by the Go runtime. The controllers, scheduler, and Kubelet do their work separately after observing stored state. There is no Java thread waiting to find out whether the Pod passes. If the request is denied, the API server returns the reason before storing the new Pod in its backing store, `etcd`.

On the assigned node, the Kubelet checks runtime prerequisites, including whether it can verify the non-root setting for the selected image and user. It talks to the runtime through the **Container Runtime Interface**, or CRI. In the normal fresh-Pod path, `RunPodSandbox` sets up the Pod’s runtime environment, `CreateContainer` supplies the container’s configuration, and `StartContainer` launches the process. The runtime and Linux kernel apply the process and filesystem controls. Admission checked the declarations; it did not apply them itself.

### See It Yourself

Apply `namespace.yaml`, then compare two direct Pod requests. Save this as `pod-defaults.yaml`. The mistake is treating the image’s `USER` instruction as a substitute for the required Pod declarations.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: ledger-policy-check
  namespace: ledger
spec:
  containers:
    - name: ledger-api
      image: registry.example.com/course/ledger-api:1.0.0 # Image USER alone is not enough.
```

Save the corrected request as `pod-restricted.yaml`. This manifest isolates the fields needed for the policy exercise; use the Deployment for the actual service.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: ledger-policy-check
  namespace: ledger
spec:
  securityContext:
    runAsNonRoot: true
    runAsUser: 10001
    seccompProfile:
      type: RuntimeDefault
  containers:
    - name: ledger-api
      image: registry.example.com/course/ledger-api:1.0.0
      securityContext:
        allowPrivilegeEscalation: false
        capabilities:
          drop: ["ALL"]
```

```bash
kubectl apply -f namespace.yaml
kubectl create --dry-run=client -f pod-defaults.yaml  # Does not test admission.
kubectl create --dry-run=server -f pod-defaults.yaml  # Sends the Pod for validation.
kubectl create --dry-run=server -f pod-restricted.yaml
```

A server-side dry run sends the request through admission without persisting the Pod. With the exercise labels and no additional rules or mutations affecting these fixtures, the first server-side request is allowed by `baseline` and produces a `restricted` warning. The corrected Pod passes without that warning. After you switch enforcement to `restricted`, rerun each server-side command separately: expect a denial for `pod-defaults.yaml` and acceptance for `pod-restricted.yaml`. No image is pulled in either dry run.

**Key points**
- Deployment template warnings and Pod enforcement happen on different requests.
- Admission checks the resulting Pod before storage; the runtime applies controls after scheduling.
- Test a Pod with server-side dry run to exercise admission without starting a container.

## Roll Out Restricted Without Breaking Releases

A namespace policy change is not an eviction. Kubernetes does not delete an existing Pod merely because you change `enforce` from `baseline` to `restricted`. The trouble comes when a release, a node maintenance operation, or an increase in traffic requires new Pods. The old copies can look healthy right up until the workload needs replacements it cannot create.

```mermaid
flowchart TD
    A["Review observed violations"] --> B["Fix the source template"]
    B --> C["Test fresh Pods under Restricted"]
    C --> D{"Replacement ready"}
    D -->|No| E["Find the failure stage"]
    E -->|Template issue| B
    E -->|Other cause| G["Fix the underlying issue"]
    G --> C
    D -->|Yes| F["Promote the production policy"]
```
1. **Review observed violations** from API warnings and retained audit events while `baseline` is enforced. Include infrequent workloads, not just the service you deploy every day.
2. **Fix the source template** so the next Deployment or job uses the corrected settings. Editing one running copy does not correct what a controller submits later.
3. **Test fresh Pods under Restricted** in a staging namespace with comparable mutation and runtime settings. Create new copies rather than checking only Pods that predate the policy.
4. At **Replacement ready**, ask whether a newly created Pod can serve. If **No**, **Find the failure stage**—admission, container startup, or application readiness. If the template caused it, return to **Fix the source template**. Otherwise, **Fix the underlying issue** and repeat the staging test.
5. If **Yes**, **Promote the production policy** in the managed namespace manifest and observe subsequent replacements there.

A common preflight mistake is to dry-run a Deployment and treat its success as proof that the namespace can be tightened. The server can validate the template for warnings, but the dry run creates no ReplicaSet and no Pod. Use a direct Pod dry run for fast feedback, then exercise the real controller path in staging. Use the actual template labels and annotations: some platforms decide whether to inject containers based on those fields.

```bash
kubectl apply --dry-run=server -f deployment.yaml  # No controller creates Pods.
kubectl create --dry-run=server -f pod-restricted.yaml  # Checks this Pod request.
```

Before the production switch, preview the label change itself. Kubernetes can report existing Pods that violate the proposed enforcement profile. Treat those warnings as leads, not as an inventory of future requests: the check cannot tell you what a dormant job or a future injection rule will submit.

```bash
kubectl label namespace ledger --dry-run=server --overwrite \
  pod-security.kubernetes.io/enforce=restricted \
  pod-security.kubernetes.io/enforce-version=v1.37
```

When staging accepts and starts fresh Pods, change `pod-security.kubernetes.io/enforce` to `restricted` in `namespace.yaml` and apply the file through your normal release process. Leave the warning and audit profiles pinned. If the production rollout stalls, inspect the ReplicaSet rather than hunting for logs from a Pod that does not exist.

```bash
kubectl rollout status -n ledger deployment/ledger-api --timeout=120s
kubectl describe replicasets -n ledger -l app=ledger-api
kubectl get events -n ledger --field-selector reason=FailedCreate
```

A ReplicaSet’s `FailedCreate` event can report a policy denial. Read the reason: Pod creation can also fail for unrelated admission rules. If the Pod exists, inspect its events and container state instead. An image that cannot run under the chosen UID, or a JVM that cannot write to `/tmp`, fails after admission and calls for a different fix.

Under load, a bad template can produce repeated failed Pod creation requests as controllers try to reach the requested replica count. That adds API traffic and event or audit volume precisely when the service needs more replicas. Fix the template or take a known compliant rollback. Repeatedly restarting the workload with the same template does not change the decision.

Some infrastructure workloads legitimately need settings `restricted` forbids. Keep them in a separately managed namespace with narrower access to change its workloads and policy. Cluster-level exemptions can be configured by namespace, request username, or `RuntimeClass`, a named selection of runtime configuration. A matching exemption skips all three Pod Security modes for that request. In particular, exempting a person who submits a Deployment is not the same as exempting the controller that creates its Pods. Avoid solving a one-workload problem by exempting a controller identity used across the cluster.

**Key points**
- Tightening enforcement does not evict old Pods, so test actual replacements.
- Use ReplicaSet events for creation failures and Pod events for failures after admission.
- Keep exceptions small and separately owned; matching exemptions also skip warning and audit checks.

## What Pod Security Is NOT

```mermaid
flowchart LR
    A["Workload security"] --> B["API permissions"]
    A --> C["Pod declarations"]
    A --> D["Network and data access"]
    A --> E["Image and runtime controls"]
```
1. **Workload security** requires several decisions; no single Kubernetes profile makes all of them.
2. **API permissions** govern whether a caller may submit or change an object at all.
3. **Pod declarations** are what Pod Security Admission evaluates: the execution settings and other fields in the requested Pod.
4. **Network and data access** determine what a running application can reach and which credentials or other data it can use.
5. **Image and runtime controls** determine which code you trust to deploy and what limits that code encounters when it runs.

### Not Permission to Use the Kubernetes API

Role-based access control, or **RBAC**, answers whether an identity may perform an action on a Kubernetes resource. Pod Security answers whether certain settings in an authorized request are acceptable. A caller denied permission to create Pods does not gain that permission by writing a compliant manifest. A caller allowed to create Pods can still have a particular manifest rejected.

### Not Network Isolation or Data Authorization

A **NetworkPolicy** describes which network traffic selected Pods may send or receive, when enforced by the cluster’s networking implementation. A Restricted Pod is not automatically prevented from reaching a database or an external service. Nor does the profile decide whether the application should read ledger data. Use separate controls for connectivity, credentials, and application authorization.

### Not an Image Scanner or a Runtime Monitor

Admission does not open `ledger-api.jar` to look for vulnerable dependencies. It also does not watch a running process for unexpected behavior. Runtime settings such as seccomp constrain what that process can do, but Restricted is not a promise that the code is trustworthy or that the container has a separate kernel. Evaluate the image and the isolation requirements independently.

**Key points**
- API authorization decides who can act; Pod Security checks what they submit.
- A compliant Pod can still have excessive network or data access.
- A policy pass says nothing about whether the application code is safe to run.

## Putting It All Together

For `ledger-api`, use three different kinds of evidence. A denial that identifies a Restricted Pod Security violation confirms that enforcement is active for the bad fixture. The accepted fixture proves a valid request can pass it. A working replacement Pod proves a controller can create a Pod that both passes admission and starts Java with the declared constraints. None of those checks is a substitute for the others.

```mermaid
flowchart LR
    A["Pinned namespace policy"] --> B["Confirm Restricted denial"]
    B --> C["Accept the good fixture"]
    C --> D["Start replacement Pods"]
    D --> E["Verify application readiness"]
```
1. **Pinned namespace policy** establishes the enforcement profile and rule version for the exercise.
2. **Confirm Restricted denial** means verifying that the server-side dry run rejected the bad fixture specifically for a Restricted Pod Security violation.
3. **Accept the good fixture** confirms that the declared controls pass admission without starting a container.
4. **Start replacement Pods** makes the Deployment controller path produce new Pods under the enforced rules.
5. **Verify application readiness** checks that the new containers can run Java and are ready to serve, rather than merely accepted by the API server.

In a lab namespace, apply the final `namespace.yaml` with enforcement set to `restricted`, then apply the Deployment.

```bash
kubectl apply -f namespace.yaml
kubectl apply -f deployment.yaml
```

If the Deployment already existed and applying it did not trigger a fresh rollout, run `kubectl rollout restart -n ledger deployment/ledger-api`. A rollout restart is a workload change; in production, schedule and observe it as you would any other release. Check the rollout and the new Pods:

```bash
kubectl rollout status -n ledger deployment/ledger-api --timeout=120s
kubectl get pods -n ledger -l app=ledger-api
```

For this minimal Deployment, a completed rollout establishes that the new containers start and Kubernetes considers them ready. It does not prove that the Java endpoint responds correctly. For a real release, use the service’s configured readiness check and send a smoke request to an endpoint with a known healthy response. Include one operation that exercises a required writable path if the service depends on it.

Keep `namespace.yaml` and `deployment.yaml` together in release review. The first file states what the cluster requires; the second states what the service needs. When either changes, ask the question that matters after a failed node or a traffic spike: **can Kubernetes create a new copy of this Java service right now, under the rules we intend to keep?**

**Key points**
- Verify both rejection of a bad Pod and acceptance of a good one.
- Exercise fresh controller-created Pods and check the application, not just admission.
- Review namespace policy and workload templates together so replacements stay deployable.
