# Rolling Updates and Rollbacks

A customer opens checkout just as you release a new version of your Java API. Until now, your team has stopped the old application before starting the new one. The new Java process needs time to start, and during that gap the customer gets an error even though neither version has a bug.

Your application runs in Pods, the units Kubernetes schedules onto machines. A Deployment declares how many copies of those Pods you want and what each copy should run. Instead of stopping all four checkout Pods, you can change the application image in the Deployment and ask Kubernetes to replace the Pods gradually.

On the next release, a fifth Pod starts with the new image. Kubernetes keeps the four old Pods while the newcomer starts. Only after the newcomer has been ready long enough does the Deployment allow an old copy to go away. For a while, customers can reach either version.

Then a release passes its startup checks but starts declining valid orders. You restore the earlier Pod configuration. Kubernetes replaces the faulty Pods with good ones, but the declined orders stay declined. That is the distinction you need to understand before relying on rollback.

**A rolling update replaces a Deployment’s Pods in stages under an availability budget, and a rollback starts another rollout using a previously recorded Pod template.**

## The Replacement Budget

A Pod template is the part of a Deployment at `spec.template` that describes the Pods to create: their labels, containers, images, and other settings. Kubernetes groups interchangeable copies of a template in a ReplicaSet, which keeps the requested number of matching Pods in existence. A rolling update changes the balance between ReplicaSets. It does not swap the image inside an already running Pod.

For checkout, set the desired replica count to four and use two whole-number limits. `maxSurge: 1` lets the Deployment request up to five replicas across its ReplicaSets during the update. With `maxUnavailable: 0`, the Deployment uses four available replicas as the floor for scaling down available old replicas. It can still lower an old ReplicaSet’s target to clean up replicas that already count as unavailable. It does not prevent a machine failure from taking a Pod away. Terminating Pods can also keep running after they stop counting toward the replica targets, so the total number of processes using resources can temporarily exceed five.

A **ready** Pod has a `Ready` condition of true. Here, an HTTP readiness probe checks whether the application can receive traffic. An **available** Pod has been ready continuously for at least `minReadySeconds`, which we set to 15. Readiness helps determine when a Service can route to a Pod. Availability determines when the Deployment can count that Pod toward its replacement budget. A new Pod can therefore receive requests before it earns permission for the Deployment to remove an old one.

```mermaid
flowchart TD
    A["Four old Pods available"] --> B["One new Pod requested"]
    B --> C["New Pod ready"]
    C --> D["New Pod available"]
    D --> E["Old ReplicaSet target reduced by one"]
    E -->|More replacements needed| B
    E -->|Final reduction| F["Four new Pods available"]
```

1. **Four old Pods available** is the starting state: the old version already meets the Deployment’s target.
2. **One new Pod requested** uses the single surge slot. The old ReplicaSet still has a target of four while the new Pod starts.
3. **New Pod ready** means the readiness probe has succeeded and the Pod is eligible for ordinary Service traffic. The 15-second availability wait is not over yet.
4. **New Pod available** means readiness held for 15 seconds. The Deployment now has an extra available replica it can trade for an old one.
5. **Old ReplicaSet target reduced by one** is the Deployment’s scale-down decision. The ReplicaSet controller selects a Pod and requests its deletion; actual process exit can take longer.
6. **Four new Pods available** is the result after that replacement cycle repeats. The new ReplicaSet has a target of four, and the old one can remain at zero for rollback history.

Integer limits make the math easy for a small Deployment. Percentages are useful if the replica count varies: Kubernetes rounds `maxSurge` up and `maxUnavailable` down. At four replicas, 25% is one either way. The important question is what that one means. With `maxUnavailable: 1`, the controller has permission to proceed with three available replicas. If four copies are barely keeping up with Friday traffic, three is not a safe floor. If the cluster has nowhere to put a fifth Pod, insisting on four available copies may stop the rollout. Neither setting creates capacity.

**Key points**
- A template change creates a new replacement cycle; changing the replica count alone does not.
- `maxSurge` grants room to request extra replicas, not a reservation on a machine.
- `maxUnavailable` constrains the controller’s decisions; it is not a promise against outages.
- `minReadySeconds` delays when a new Pod counts toward the availability budget, not when it can first receive traffic.

## Set Up a Release You Can Observe

Use a small checkout API whose version is visible in an HTTP response. Put the following two classes in a Spring Boot project with `spring-boot-starter-webmvc` and `spring-boot-starter-actuator`. The first starts the application; the second exposes `/version`. Use an explicit version value in each Pod template so you can tell which version answered a request.

```java
package com.example.checkout;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CheckoutApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(CheckoutApplication.class, arguments);
    }
}
```

```java
package com.example.checkout;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class VersionController {

    private final String version;

    public VersionController(@Value("${checkout.version}") String version) {
        this.version = version;
    }

    @GetMapping("/version")
    public String version() {
        return version;
    }
}
```

In `src/main/resources/application.yml`, enable the Actuator health groups used by the probes. Set Spring’s per-phase shutdown timeout with the Pod’s overall termination grace period in mind. Budget for other shutdown phases and JVM exit as well; neither setting guarantees every request or connection will drain.

```yaml
checkout:
  version: ${APP_VERSION:local}
server:
  shutdown: graceful
spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
management:
  endpoint:
    health:
      probes:
        enabled: true
```

Build the executable JAR as `target/checkout.jar`. For example, in a Maven project configure the build’s final name as `checkout` and run the Spring Boot Maven plugin’s `repackage` goal as part of packaging. Use this `Dockerfile` to put the JAR on a Java 25 runtime. The JSON form of `ENTRYPOINT` starts Java directly so the container runtime can deliver termination signals to it.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/checkout.jar /app/checkout.jar
ENTRYPOINT ["java", "-jar", "/app/checkout.jar"]
```

Put the starting release in `checkout.yml`. Replace `registry.example.com/team/checkout` with a registry path your cluster can pull from, and publish the two example release tags before using the commands. The example assumes tags are unique and never overwritten. In production, prefer storing the image digest, a content identifier of the form `sha256:…`, in the template so the earlier record points to the exact earlier image.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: checkout
spec:
  replicas: 4
  revisionHistoryLimit: 5
  minReadySeconds: 15
  progressDeadlineSeconds: 180
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  selector:
    matchLabels:
      app: checkout
  template:
    metadata:
      labels:
        app: checkout
    spec:
      terminationGracePeriodSeconds: 40
      containers:
        - name: checkout
          image: registry.example.com/team/checkout:1.4.2
          env:
            - name: APP_VERSION
              value: "1.4.2"
          ports:
            - name: http
              containerPort: 8080
          startupProbe:
            httpGet:
              path: /actuator/health/liveness
              port: http
            periodSeconds: 5
            failureThreshold: 24
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: http
            periodSeconds: 5
            failureThreshold: 2
          resources:
            requests:
              cpu: 250m
              memory: 384Mi
            limits:
              memory: 768Mi
---
apiVersion: v1
kind: Service
metadata:
  name: checkout
spec:
  selector:
    app: checkout
  ports:
    - name: http
      port: 80
      targetPort: http
```

The resource requests are the capacity each Pod asks the scheduler to find; these numbers illustrate the example, not a sizing recommendation. The startup probe gives Java time to start before readiness probing begins. The readiness probe decides whether an individual Pod should be offered traffic. The Service is the stable network destination for clients. It selects both old and new Pods by `app: checkout`, so it does not need to change when the image changes.

```mermaid
flowchart LR
    A["Client"] --> B["Checkout Service"]
    B --> C["Ready old Pods"]
    B --> D["Ready new Pod"]
    E["Starting new Pod"] --> D
```

1. **Client** sends an HTTP request to **Checkout Service**, using the same destination throughout the update.
2. **Checkout Service** can route the request to **Ready old Pods**, which still match the Service selector.
3. **Checkout Service** can also route to **Ready new Pod** once its endpoint is eligible and the network data plane has picked up the change. A Service does not promise an even split or a particular version for the next request.
4. **Starting new Pod** represents the new Pod before it passes readiness. It becomes **Ready new Pod** only after the checks permit it; there is no ordinary Service traffic arrow to the starting Pod.

Apply the starting release and wait for it to settle. To update, change the image and `APP_VERSION` together in `checkout.yml` before applying it again. That is one Pod template change instead of two separate updates with a misleading version value in between.

```bash
kubectl apply -f checkout.yml
kubectl rollout status deployment/checkout --timeout=5m

# Edit both the image tag and APP_VERSION to 1.4.3, then apply.
kubectl apply -f checkout.yml
kubectl rollout status deployment/checkout --timeout=5m
```

The client-side `--timeout=5m` limits how long your command waits. `progressDeadlineSeconds: 180` is a Deployment setting: it gives the controller a limit for lack of progress to report, not a fixed release duration and not an automatic rollback timer.

**Key points**
- Change the image and related configuration in one Pod template update.
- Keep the Service selector stable across releases so both versions can serve during overlap.
- Probe the application port; a running Java process is not enough to show the app can serve.
- Use immutable image references if you want history to identify a reproducible release.

## Under the Hood

`kubectl apply -f checkout.yml` does not run the rollout. It sends the desired Deployment change to the Kubernetes API server. The API server validates the object and persists it in etcd, the control plane’s backing store. From then on, several independent controllers move observed state toward the new desired state. Each pass through that work is a **reconciliation**. Your terminal can disconnect after the write without cancelling it.

```mermaid
sequenceDiagram
    participant CLI as kubectl
    participant API as API server
    participant DEP as Deploy ctrl
    participant RS as RS ctrl
    participant RUN as Pod runtime
    CLI->>API: Apply template
    API-->>DEP: Deployment changed
    DEP->>API: Create or scale new ReplicaSet
    API-->>RS: ReplicaSet target changed
    RS->>API: Create Pod
    RUN->>API: Bind Pod and report Ready
    API-->>RS: Pod Ready changed
    RS->>API: Report available replicas
    API-->>DEP: ReplicaSet status changed
    DEP->>API: Scale down old ReplicaSet
    API-->>RS: Old target changed
    RS->>API: Delete old Pod
```

1. **kubectl** applies the template to the **API server**. The resulting Deployment specifies the same desired count but a different Pod template.
2. The **API server** exposes the changed Deployment on a watch, a stream of object changes, to **Deploy ctrl**, the Deployment controller. The controller queues work for this Deployment.
3. **Deploy ctrl** compares the template to its owned ReplicaSets. It asks the **API server** to create or scale the matching new ReplicaSet within the surge limit. It does not create Pods itself.
4. The **API server** exposes that target change to **RS ctrl**, the ReplicaSet controller, which compares the target with the Pods the ReplicaSet owns.
5. **RS ctrl** asks the **API server** to create a Pod from the template because the new ReplicaSet is below its target.
6. **Pod runtime** groups two actors for readability. The scheduler binds the Pod to a suitable node through the **API server**. That node’s kubelet starts the containers through the container runtime, runs the probes, and reports readiness through the **API server**.
7. The **API server** exposes the Ready change to **RS ctrl**. A ready Pod is not immediately an available replica when `minReadySeconds` is nonzero.
8. **RS ctrl** reports replica counts, including the available count, to the **API server**. Once the continuous readiness interval has elapsed, the new Pod counts as available.
9. The **API server** exposes the ReplicaSet status change to **Deploy ctrl**. The controller rechecks the availability budget using the updated counts.
10. **Deploy ctrl** lowers the old ReplicaSet target through the **API server** because an old replica can now be removed without dropping below the allowed floor.
11. The **API server** exposes the lower target to **RS ctrl**, which has more active Pods than the old ReplicaSet now needs.
12. **RS ctrl** asks the **API server** to delete an old Pod. Deletion initiates termination; it is not proof that the Java process has exited. The cycle repeats until replacement is complete.

The Deployment and ReplicaSet controllers run in the control plane’s `kube-controller-manager`. They watch resources through shared informers, which maintain local object caches, and put reconciliation keys onto work queues. Controller workers process those keys independently of the `kubectl` request. A key identifies an object by namespace and name; the worker reads current state when it handles the key rather than treating every watch notification as an instruction to execute once. That matters because updates can arrive close together, watches can reconnect, and a worker can retry a failed API write.

The ownership chain is recorded on the objects. The Deployment owns its ReplicaSets, and each ReplicaSet owns its Pods through `metadata.ownerReferences`. The Deployment controller also sets a `pod-template-hash` label on its ReplicaSets and their Pod templates, and uses it in the ReplicaSet selectors to keep different templates from selecting the same Pods. The checkout Service deliberately ignores that hash. It selects on `app: checkout`, which is how both sets of Pods can be part of one Service during a rollout.

Two separate paths act on readiness. The replica controllers use it to decide how far replacement can proceed. For traffic, the EndpointSlice controller publishes Service backend addresses and their conditions in EndpointSlice objects. The cluster’s networking implementation uses those records to route new traffic. Neither path waits for the other. During termination, a terminating endpoint is marked not ready for ordinary traffic, but that change takes time to reach routing components and does not close an existing connection.

Rollback uses the same machinery. Deployment revisions are numbered records of Pod templates kept in ReplicaSets. When you run `kubectl rollout undo deployment/checkout --to-revision=1`, `kubectl` looks up the retained template for revision 1. It skips the undo if that template already matches the live template; otherwise it patches the Deployment. The controller can reuse a matching ReplicaSet, scaling it up under the **current** Deployment strategy. Rolling back from a completed release to a different retained template normally makes that template current at a higher revision number after reconciliation. Do not read the revision counter as an application version or assume undo rewinds it.

### See It Yourself

Start these watches in separate terminals before applying the update. The first two show ReplicaSet targets and Pod status, each with a `pod-template-hash` column so you can match Pods to ReplicaSets. The third shows EndpointSlice changes for the Service. The final command prints the Deployment conditions so you can distinguish progress from availability.

```bash
kubectl get replicasets -l app=checkout -L pod-template-hash --watch
```

```bash
kubectl get pods -l app=checkout -L pod-template-hash --watch
```

```bash
kubectl get endpointslices -l kubernetes.io/service-name=checkout --watch -o yaml
```

```bash
kubectl get deployment checkout -o jsonpath='{range .status.conditions[*]}{.type}{"\t"}{.status}{"\t"}{.reason}{"\n"}{end}'
```

Look for a new Pod becoming ready while the old ReplicaSet still has its original target. If you miss that short interval, increase `minReadySeconds` in a disposable test Deployment and repeat. Then compare the moment the old target drops with the period during which an old Pod is still terminating. The two observations show why traffic eligibility, the availability budget, and process lifetime are not the same thing.

**Key points**
- An API write starts the rollout; independent controllers reconcile it after the client leaves.
- The Deployment controller scales ReplicaSets; ReplicaSet controllers create and delete Pods.
- Service traffic and Deployment availability use readiness for different decisions on different paths.
- Undo restores a retained template through the same rollout machinery, not a running process.

## Where Rollouts Fail in Production

With zero allowed unavailability, first check whether the rollout has created a new Pod. If it has, check whether the Pod is scheduled, running, or ready. These are different failure boundaries. A Pod without a node may need more schedulable capacity. A scheduled Pod may fail to pull the image. A running container may never pass the readiness check. Reducing `maxUnavailable` cannot fix any of those conditions; raising it can merely transfer the cost to the live fleet.

```mermaid
flowchart TD
    A["Rollout stops advancing"] --> I{"New Pod exists?"}
    I -->|No| J["Inspect Deployment and ReplicaSet events"]
    I -->|Yes| B{"New Pod scheduled?"}
    B -->|No| C["Inspect scheduling events"]
    B -->|Yes| D{"Container running?"}
    D -->|No| E["Inspect image and startup events"]
    D -->|Yes| F{"Pod Ready?"}
    F -->|No| G["Inspect probes and app logs"]
    F -->|Yes| H["Check availability and errors"]
```

1. **Rollout stops advancing** means the observed replacement is not moving. **New Pod exists?** separates creation failures from scheduling and startup failures. If there is no new Pod, **Inspect Deployment and ReplicaSet events** for a failed creation or another controller-level blocker.
2. **New Pod scheduled?** separates placement from startup. If no node is assigned, **Inspect scheduling events** for an explanation such as insufficient requested memory or a placement rule.
3. If the Pod is scheduled, **Container running?** asks whether the application container is actually running. If not, **Inspect image and startup events** for pull errors or restarts; a Pod can have a node without ever getting a healthy process.
4. If the container runs, **Pod Ready?** asks whether that process passes the readiness decision. If not, **Inspect probes and app logs** to compare the configured endpoint with what the application reports.
5. If the Pod is ready, **Check availability and errors**: verify readiness remained true for the configured interval, then check whether real checkout calls work. An HTTP 200 from Actuator does not prove payment authorization works.

```bash
kubectl describe deployment checkout
kubectl get pods -l app=checkout -L pod-template-hash -o wide

# Paste the name of a Pod from the new ReplicaSet.
read -r pod_name
kubectl describe pod "$pod_name"
kubectl logs "$pod_name" -c checkout
```

If no machine can fit the surge Pod, the controller can leave all four old copies serving while the new one waits. Reserve enough requested CPU and memory for the extra Pod before releasing. Also account for terminating Java processes, which can still use memory or hold database connections while replacements start. Allowing one unavailable replica to avoid waiting for a spare slot is an explicit trade: it is reasonable only if the remaining copies can meet demand.

A readiness check that only proves the port is open can make a release look successful while requests fail. Conversely, if every Pod’s readiness check requires the same overloaded shared database to answer, one database incident can remove the entire fleet from ordinary Service routing. Keep readiness focused on whether that Pod should receive requests, and use a separate functional check to verify checkout with safe test data. Compare errors and latency by release rather than relying on an aggregate that can hide failures in the first new Pod.

Plan for overlap at the database too. If version `1.4.2` reads an `orders.customer_note` column, dropping it as part of releasing `1.4.3` breaks old Pods that are still serving. It also breaks a rollback to `1.4.2`.

```sql
-- Wrong in the same release: old and rollback Pods still read this column.
ALTER TABLE orders DROP COLUMN customer_note;
```

```sql
-- First release: add a nullable replacement and keep the old column.
ALTER TABLE orders ADD COLUMN delivery_note text;
```

Adding the column is just the first step. Deploy compatible code that keeps both representations usable while old and new writers overlap. Give reads a fallback where needed, backfill existing rows separately, and make sure data produced by the new version remains readable by the old one. Drop the old column only in a later release, after old readers and writers are gone and you no longer need that rollback path. Even an additive schema change can need a database lock, so plan its execution separately from application replacement.

A stalled rollout can cause the Deployment’s `Progressing` condition to become false with reason `ProgressDeadlineExceeded`. Kubernetes reports that state; it does not choose between waiting, fixing the new release, and undoing it. A bad release can also complete with no deadline error at all if its Pods pass readiness. Monitor operational outcomes as well as the controller’s progress.

**Key points**
- Diagnose scheduling, container startup, and readiness in that order.
- Budget for the surge Pod and for processes that have not finished terminating.
- Keep data compatible with both versions throughout the overlap and rollback window.
- A progress deadline reports a stall; customer-facing checks tell you whether checkout works.

## What Rolling Updates and Rollbacks Is NOT

### Not a Canary Release

A canary release exposes a selected portion of traffic to a new version, evaluates the result, and only then expands exposure. One surge Pod can look like a canary, but the Deployment controller does not hold that Pod at a chosen traffic percentage or wait for your success metrics. It continues when its availability rules allow it. If you need a decision gate before broader exposure, use a release process that explicitly controls routing and promotion.

### Not a Guarantee of Unbroken Connections

A ready replacement makes capacity available to start new work. It cannot rescue a request still running in an old process when that process is killed, or move an open connection to another Pod. Graceful shutdown gives accepted work time to finish. The Pod grace period remains finite, and endpoint removal takes time to propagate. If checkout clients retry, make order submission safe to retry under the same order key so a lost response does not create a second order.

### Not a Restore of External State

Undo does not reverse a charge, restore a dropped database column, or recover the earlier contents of a ConfigMap that kept the same name. A ConfigMap is a separate Kubernetes object containing non-secret configuration; the Pod template can store a reference to it, not a historical snapshot of it. Keep release-coupled configuration under versioned names when it must move with the template. Retain the images and configuration objects those historical templates reference.

```mermaid
flowchart LR
    A["Deployment undo"] --> B["Earlier Pod template"]
    B --> C["Replacement Pods"]
    A -. does not restore .-> D["Database and payment state"]
```

1. **Deployment undo** selects an earlier revision and restores its **Earlier Pod template** to the Deployment.
2. **Earlier Pod template** supplies the container and configuration references for **Replacement Pods**. Those references must still resolve to what the earlier version needs.
3. The dashed **does not restore** link marks the boundary: undo does not reverse database writes or payment effects. Those systems require their own recovery steps if the faulty release changed them.

**Key points**
- A surge slot does not select a percentage of traffic or create a promotion gate.
- Availability is about replacement capacity, not uninterrupted requests or connections.
- Rollback restores a template, not the past contents of systems that template uses.

## Putting It All Together

Treat the release as two decisions: can the platform replace the Pods, and should customers keep using the result? Before releasing `1.4.3`, confirm that four checkout replicas meet peak demand, a fifth can fit, and `1.4.2` still works with any database change. Record the known-good revision before applying the change. The previous revision is not necessarily the last healthy one if several fixes have been attempted.

```mermaid
flowchart TD
    A["Record known-good revision"] --> B["Apply one template change"]
    B --> C{"Replacement complete?"}
    C -->|Not yet, still progressing| I["Keep watching"]
    I --> C
    C -->|Stalled| D["Diagnose rollout"]
    C -->|Yes| E{"Checkout checks pass?"}
    E -->|Yes| F["Keep release and monitor"]
    E -->|No| G["Restore known-good template"]
    D -->|Fix and recheck| I
    D -->|Abort release| G
    G --> H["Verify recovery"]
```

1. **Record known-good revision** preserves the identity of the template that was serving successfully before the change.
2. **Apply one template change** updates the image and version value together. **Replacement complete?** asks whether the Deployment reports rollout completion. If it is still making progress, **Keep watching**.
3. If replacement stalls, **Diagnose rollout** uses controller events, scheduling events, container state, and readiness to find the blocker. Fix it and recheck progress, or abort and **Restore known-good template**.
4. If replacement completes, **Checkout checks pass?** asks a different question: can a representative request succeed through the same Service path customers use?
5. If the checks pass, **Keep release and monitor** means watching errors and latency under real traffic. If they fail, **Restore known-good template** starts another rollout rather than waiting for Kubernetes to infer that the release is bad.
6. After restoring the template, **Verify recovery** checks both replacement progress and customer-visible behavior. The undo command succeeding is not recovery by itself.

Run `kubectl rollout history` before the release to identify the revision you intend to keep. Inspect that revision rather than copying the example number. The final `undo` below assumes revision `1` is known good and still retained.

```bash
kubectl rollout history deployment/checkout
kubectl rollout history deployment/checkout --revision=1

kubectl apply -f checkout.yml
kubectl rollout status deployment/checkout --timeout=5m
```

```bash
# Wrong: deleting Pods does not restore the previous template.
kubectl delete pods -l app=checkout
```

Deleting Pods can remove healthy capacity, and the controllers will still work toward the current, faulty template. To restore the known-good template in this example, use the recorded revision:

```bash
kubectl rollout undo deployment/checkout --to-revision=1
kubectl rollout status deployment/checkout --timeout=5m
kubectl get replicasets -l app=checkout
```

After undo, repeat the functional checkout check and inspect error rates. An in-cluster client can request `/version` through the Service to confirm which application version it reaches, but that endpoint is not a substitute for the checkout operation. If the faulty release wrote incompatible data or declined real orders, start the appropriate data repair or incident response separately.

Finally, restore the known-good image and `APP_VERSION` in `checkout.yml` as well. Undo changes the live Deployment; it does not edit your file. If an automated deployment system reapplies that file, reverting the declared release through that system is the durable fix. Otherwise, the next reconciliation can bring back the same release you just removed.

**Key points**
- Record a known-good revision and keep its image and configuration available.
- Verify controller completion and customer-visible behavior separately.
- Restore the template to roll back; deleting Pods only recreates the desired state.
- Align the declared release with the recovered live state so the bad release stays out.
