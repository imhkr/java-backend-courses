# GitOps with Argo CD

On Tuesday, the ledger team pushed a fixed Spring Boot image under the tag `latest`. The running Pods kept serving the old code. Later, a replacement Pod pulled the new image. Two Pods from the same Deployment were now running different builds, and the Deployment still said `latest`.

The on-call engineer patched the Deployment to get both Pods onto the same build. That stopped the incident, but the fix existed only in the cluster. A teammate looking at Git could neither identify the running build nor tell which change would restore the previous one.

The team changed what a release meant. The build now publishes an image and records its *digest*, a content identifier that names what was published. A production release is a reviewed Git change that replaces one digest with another.

Argo CD reads that change and updates the cluster. The next time someone edits the Deployment directly, Argo CD can detect the difference and, if the team has enabled that policy, restore the value in Git. The on-call engineer can trace a release from a commit to the workload and still check separately whether the workload serves requests.

**GitOps with Argo CD is an operating model in which Git declares the intended Kubernetes resources and an Argo CD controller compares and synchronizes the live resources according to policy.**

## Make Git the Release Record

The problem with `latest` is not its spelling. A tag is a name a registry can point at different content over time. If Git stores only that name, merging a commit does not necessarily identify new bytes, and reverting a commit does not necessarily bring old bytes back. Setting `imagePullPolicy: Always` does not fix that: Kubernetes checks the image reference when starting a container, not continuously for containers already running.

The ledger team keeps Java source in `ledger-api` and production manifests in `ledger-delivery`. A manifest is a file that describes a Kubernetes object. The build publishes the image; the delivery repository records which image production should run. Argo CD has no need to compile the code or push to the image registry.

```mermaid
flowchart LR
    B["Build pipeline"] --> R["Image registry"]
    B --> G["Delivery Git"]
    G --> A["Argo CD"]
    A --> K["Kube API"]
    K --> N["Kube nodes"]
    N --> R
```

1. **Build pipeline** publishes an image to **Image registry**. The registry provides the digest for the published content.
2. **Build pipeline** supplies that digest for a reviewed change in **Delivery Git**. Publishing the image does not itself authorize a production release.
3. **Delivery Git** supplies the manifests to **Argo CD**. Those manifests describe the intended resources, also called the desired state.
4. **Argo CD** sends changes to **Kube API**, the Kubernetes API server, when the Application's policy permits them.
5. **Kube API** exposes assigned Pods to **Kube nodes** after Kubernetes creates and schedules them.
6. **Kube nodes** fetch the referenced image from **Image registry** if needed to start their containers. Argo CD does not pull the image on their behalf.

For the exercise, the app needs only an endpoint whose response you can check after deployment. This is `src/main/java/com/example/ledger/LedgerApplication.java` in a Java 25 Maven project using Spring Boot 4.2.0 and `spring-boot-starter-webmvc`.

```java
package com.example.ledger;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class LedgerApplication {

    public static void main(String[] args) {
        SpringApplication.run(LedgerApplication.class, args);
    }

    @GetMapping("/status")
    public String status() {
        return "ok";
    }
}
```

Configure the Spring Boot Maven plugin to package an executable jar named `target/ledger-api.jar`. This `Dockerfile` runs that jar without a root user. Build for the architecture of your Kubernetes nodes.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/ledger-api.jar /app/ledger-api.jar
USER 10001:10001
ENTRYPOINT ["java", "-jar", "/app/ledger-api.jar"]
```

Replace the example registry host with one you can push to and the cluster can pull from. Authenticate the build and cluster separately. After publishing, take the digest from the registry inspection, not from a local image ID.

```bash
mvn verify
image_tag='registry.example.com/ledger/ledger-api:1.8.4'
docker build --tag "$image_tag" .
docker push "$image_tag"
docker buildx imagetools inspect "$image_tag"
```

Here is the wrong value to put in the production Deployment:

```yaml
image: registry.example.com/ledger/ledger-api:latest # Wrong: Git does not identify the build.
```

The production manifest in the next section uses `image@sha256:...` instead. Retain the published content for as long as you might roll back to it. A digest can identify an image that the registry no longer serves.

**Key points**
- Publishing an image and approving it for production are separate decisions.
- A digest pins image content; a mutable tag does not.
- Keep previous release images available, not just their references in Git.

## Define the Production Application

An Argo CD `Application` is a Kubernetes object that says what to read, where to deploy it, and how to synchronize it. An `AppProject` is a policy object that restricts which sources, destinations, and resource kinds its Applications can use. Here, one Application owns one Java Deployment and one Service in a pre-created namespace. It does not manage its own permissions.

Use an Argo CD installation compatible with your Kubernetes cluster. This example assumes Argo CD runs in the `argocd` namespace and targets the same cluster. Replace the example repository URL in both bootstrap files and configure repository access in Argo CD if the repository is private.

```mermaid
flowchart TD
    P["AppProject ledger"] --> A["Application ledger-prod"]
    A -->|Declares source path| G["apps/ledger-prod"]
    A --> N["Namespace ledger-prod"]
    N --> D["Deployment ledger-api"]
    N --> S["Service ledger-api"]
    D --> R["Ledger Pods"]
    S --> R
```

1. **AppProject ledger** limits which sources, destinations, and resource kinds **Application ledger-prod** can use.
2. **Application ledger-prod** declares **apps/ledger-prod** as the source path. Argo CD’s repo server reads and renders that path at the selected revision.
3. **Application ledger-prod** targets **Namespace ledger-prod** in the local cluster.
4. **Namespace ledger-prod** contains **Deployment ledger-api**, which declares the Java Pod template and replica count.
5. **Namespace ledger-prod** also contains **Service ledger-api**, which exposes the selected Pods on a stable port.
6. **Deployment ledger-api** results in **Ledger Pods** through the Deployment and ReplicaSet controllers.
7. **Service ledger-api** selects **Ledger Pods** by label. It does not select the Deployment object or affect how many Pods run.

Store the project as `bootstrap/project.yaml` in `ledger-delivery`. The destinations list allows the Application to write to the specified namespace, not to every namespace on the destination cluster. The resource list allows this application to declare Deployments and Services; the Pods and ReplicaSets created by Kubernetes do not need to appear there.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: ledger
  namespace: argocd
spec:
  sourceRepos:
    - https://git.example.com/platform/ledger-delivery.git
  destinations:
    - server: https://kubernetes.default.svc
      namespace: ledger-prod
  namespaceResourceWhitelist:
    - group: apps
      kind: Deployment
    - group: ""
      kind: Service
```

The project limits delivery through Argo CD. It does not grant the controller credentials, replace Kubernetes authorization, or restrict what someone with direct cluster access can do. Treat the ability to edit the project, the Application, or the production branch as production access.

Store the Application as `bootstrap/application.yaml`. A *sync* is the operation that brings live resources toward their Git declarations. *Drift* is an unexpected difference in live state, such as a replica count changed by hand. Self-healing allows automated sync to correct drift without waiting for a new commit. *Pruning* lets sync delete tracked objects that Git no longer declares.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: ledger-prod
  namespace: argocd
spec:
  project: ledger
  source:
    repoURL: https://git.example.com/platform/ledger-delivery.git
    targetRevision: main
    path: apps/ledger-prod
  destination:
    server: https://kubernetes.default.svc
    namespace: ledger-prod
  syncPolicy:
    automated:
      selfHeal: true # Correct live drift without a new commit.
      prune: true
      allowEmpty: false
    syncOptions:
      - PruneLast=true
    retry:
      limit: 2
      backoff:
        duration: 5s
        factor: 2
        maxDuration: 30s
```

`targetRevision: main` follows a moving branch, so a merge there can release to production. `https://kubernetes.default.svc` means the cluster where Argo CD runs; it does not mean whichever cluster your terminal currently targets. Keeping `bootstrap/` outside `apps/ledger-prod/` prevents this Application from rendering its own control objects as workload manifests.

Store the following two objects in `apps/ledger-prod/workload.yaml`. The destination namespace supplies the namespace that the manifests omit. **Replace the example digest with the real published digest before merging.** The readiness probe asks whether the Java process can answer HTTP on `/status`; it does not check the ledger's business dependencies.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ledger-api
spec:
  replicas: 2
  selector:
    matchLabels:
      app: ledger-api
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      maxSurge: 1
  template:
    metadata:
      labels:
        app: ledger-api
    spec:
      containers:
        - name: ledger-api
          # Use the digest reported by your registry, not this example.
          image: registry.example.com/ledger/ledger-api@sha256:0000000000000000000000000000000000000000000000000000000000000000
          ports:
            - name: http
              containerPort: 8080
          readinessProbe:
            httpGet:
              path: /status
              port: http
---
apiVersion: v1
kind: Service
metadata:
  name: ledger-api
spec:
  selector:
    app: ledger-api
  ports:
    - port: 80
      targetPort: http
```

`maxUnavailable: 0` asks the Deployment not to reduce availability during the rolling update, while `maxSurge: 1` lets it create one extra Pod. This trades capacity for availability. If the scheduler cannot place the extra Pod, Git can be correct and Argo CD can apply the Deployment successfully while the rollout remains stuck.

**Key points**
- The Application selects the Git revision, manifest path, destination, and sync policy.
- The AppProject bounds what that Application can deploy; Kubernetes still authorizes each write.
- A valid Deployment change does not guarantee the cluster has capacity to roll it out.

## Under the Hood

The line `targetRevision: main` does not start a long-lived Git command for this Application. At startup, the Argo CD application controller watches `Application` and `AppProject` objects and starts workers to process queued work. For managed clusters it builds live-resource caches using Kubernetes API discovery, initial lists, and watches. A watch streams changes after the initial list, so a comparison does not need to fetch every object in a namespace again.

The controller runs separate workers for refreshing application status and processing sync operations. These are Go goroutines, not threads in the ledger JVM. That separation matters: evaluating whether an app differs from Git is not the same job as applying changes and waiting for Kubernetes to report progress.

```mermaid
sequenceDiagram
    participant C as App controller
    participant R as Repo server
    participant G as Git
    participant K as Kube API
    participant W as Rollout actors
    K-->>C: Application or live event
    C->>R: Request desired manifests
    R->>G: Resolve and fetch main
    G-->>R: Commit and source files
    R-->>C: Commit and rendered objects
    C->>C: Compare with live cache
    par Refresh path
        C->>K: Publish comparison revision, sync status, and health
    and Automated sync path
        opt Automated sync is eligible
            C->>K: Set sync operation on the Application for the resolved commit
            K-->>C: Application operation event
            C->>C: Process the operation on the sync queue
            C->>K: Apply desired workload objects
            Note over C,K: The operation worker reports progress and outcome separately
            loop Workload reconciliation
                K-->>W: Deliver Deployment, ReplicaSet, or Pod events to the relevant actor
                W->>K: Reconcile child objects, bind Pods, or report workload status
                K-->>C: Stream resource events
            end
            C->>K: Publish refreshed sync status and health as needed
        end
    end
```

1. **Kube API** sends an Application or live-resource event to **App controller**. The controller can queue a refresh; periodic reconciliation also checks Git without waiting for an event. A webhook can prompt a refresh sooner, but it is not the deployment payload.
2. **App controller** asks **Repo server** for the desired manifests through the `GenerateManifest` RPC. The request identifies the repository, revision, and source path. Repository access is handled by the repository service, independently of the controller's cluster credentials.
3. **Repo server** resolves `main` through **Git** and fetches source as needed. The diagram shows the path when it needs the repository; a reusable cache entry can avoid repeated work.
4. **Git** supplies the commit and its files to **Repo server**. Resolving the branch to a commit means a comparison can be tied to a specific snapshot even though `main` can move again.
5. **Repo server** returns the resolved commit and rendered objects to **App controller**. Here, rendering means reading plain Kubernetes YAML and returning serialized objects. Manifest caching lets Argo CD reuse results for matching inputs instead of rendering on every refresh.
6. **App controller** matches desired and live objects by API group, kind, namespace, and name. It compares object fields, not YAML text or image bytes. Resource tracking metadata tells it which live objects belong to this Application. The comparison reports a sync state: `Synced` means no relevant differences were found, while `OutOfSync` means there are differences to reconcile. A failed render is a comparison failure, not a green result.
7. If policy permits a sync, **App controller** processes a sync operation for the resolved revision and sends writes to **Kube API**. With the options shown here, applying uses client-side `kubectl apply` semantics: create missing objects, or compute patches for existing objects using the desired object, live object, and last-applied configuration. The Kubernetes API server authorizes and validates the requests before persisting changes. The operation can also delete objects if pruning is enabled.
8. **Rollout actors** react to different objects through **Kube API**. An image-reference change updates the Deployment’s Pod template. The Deployment controller scales a matching ReplicaSet or creates one if needed. The ReplicaSet controller reconciles Pods for that ReplicaSet. The scheduler binds unscheduled Pods to nodes, and kubelets watch for Pods assigned to their nodes, start their containers, and run their readiness probes.
9. **Rollout actors** report their status through **Kube API**. Pod readiness and Deployment replica counts describe rollout progress. They do not prove a ledger transaction works.
10. **Kube API** streams the resulting events back to **App controller**. The controller updates its cache and can refresh the comparison and health without a new Git commit.
11. The refresh worker publishes the comparison revision and result in `.status.sync` and aggregate resource health in `.status.health` without waiting for a sync or rollout. The operation worker reports sync progress and outcome separately in `.status.operationState`. A Deployment can already match Git while its new Pods are not yet ready.

The distinction between comparison and delivery explains why a green badge can be misleading. `Synced` answers whether the resources match the revision Argo CD compared. `Healthy` answers what Argo CD can infer from the live resources' reported state. Neither answers whether that revision is the one you just merged or whether customers can post a ledger entry.

### See It Yourself

After bootstrapping the Application, inspect its status and compare it with the Deployment rollout. These log commands assume the standard Argo CD workload names.

```bash
argocd app get ledger-prod
kubectl -n argocd describe application ledger-prod
kubectl -n argocd logs statefulset/argocd-application-controller --since=10m
kubectl -n argocd logs deployment/argocd-repo-server --since=10m
kubectl -n ledger-prod rollout status deployment/ledger-api --timeout=180s
```

A bad source path or missing repository access sends you to the Application's comparison conditions and the repo server. A rejected write sends you to the operation result and controller logs. An accepted Deployment that cannot become available sends you to the Deployment and Pod events. This order tells you which component owns the next action.

**Key points**
- The repo server produces desired objects; the application controller compares them with cached live objects.
- Comparison and sync use separate work queues; a comparison does not itself change a workload.
- Argo CD writes Kubernetes objects. Kubernetes controllers and kubelets run the rollout.
- Check the revision, sync result, and health separately.

## Operate the Reconciliation Loop

Self-healing and pruning control different parts of reconciliation. Self-healing lets live-only drift trigger an automated sync without a new Git revision. A sync triggered by a Git change can also restore declared values even if self-healing is off. Pruning lets a sync delete tracked objects that are no longer declared. Review deletions and renames as carefully as image changes.

```mermaid
flowchart TD
    A["Comparison finds a difference"] --> B["Live replica count changed"]
    A --> C["Tracked Service removed from Git"]
    B --> D["Self-heal can restore Git value"]
    C --> E["Prune can delete live Service"]
```

1. **Comparison finds a difference** covers both cases shown here: **Live replica count changed** means an existing object differs from Git; **Tracked Service removed from Git** means a live object no longer has a desired counterpart.
2. **Live replica count changed** leads to **Self-heal can restore Git value** because the example declares two replicas and authorizes Argo CD to restore that count.
3. **Tracked Service removed from Git** leads to **Prune can delete live Service** because the example authorizes deletion of tracked objects no longer present in the render. It does not authorize clearing everything that happens to be in the namespace.

### Give Each Field One Owner

In a sandbox, wait for the example to be healthy and try this with no autoscaler installed. The direct scale command is the wrong way to make a lasting capacity change, but it is a useful way to demonstrate drift.

```bash
kubectl -n ledger-prod scale deployment/ledger-api --replicas=3 # Drift exercise only.
kubectl -n ledger-prod get deployment ledger-api --watch
```

Argo CD can restore the Deployment's desired count to two. The change may be too brief to produce a third ready Pod. If you want three fixed replicas, change `spec.replicas` in `apps/ledger-prod/workload.yaml` to `3` and review and merge that change.

The right answer differs when a HorizontalPodAutoscaler owns the replica count. It adjusts the count using metrics. Leaving a fixed count in Git and letting both controllers reconcile it can cause repeated writes and scaling in opposite directions under load. Prefer omitting `spec.replicas` from the rendered Deployment when the autoscaler owns it. Test the handoff on an existing Deployment; removing a field previously managed by apply is itself a change.

If an upstream template insists on emitting the field, scope the exception to that field and object. Merge this fragment into the existing Application without dropping its other sync options.

```yaml
spec:
  ignoreDifferences:
    - group: apps
      kind: Deployment
      name: ledger-api
      namespace: ledger-prod
      jsonPointers:
        - /spec/replicas
  syncPolicy:
    syncOptions:
      - PruneLast=true
      - RespectIgnoreDifferences=true # Also preserve the live value during sync.
```

By default, `ignoreDifferences` changes the comparison, not what gets applied on a later sync. `RespectIgnoreDifferences=true` tells Argo CD to use the live value for ignored fields when applying to an existing object. On first creation there is no live value to preserve. Do not ignore a whole Deployment just to hand off one field.

### Treat Deletes and Retries as Production Changes

`PruneLast=true` puts pruning in a final sync wave, after the other resources have been deployed and reached the required health. It is useful when a change both introduces a replacement and removes the old object. It does not prove that clients have switched to the replacement. A Service rename, for example, can still break consumers using its old name.

`allowEmpty: false` protects this automated sync policy from pruning an Application down to zero desired resources. It does not protect a single critical Service removed accidentally while the Deployment remains. Review the rendered object list and the removal list, not just the lines changed in a template. If the team cannot safely review deletes yet, leave automated pruning off and require a deliberate prune.

The retry policy allows up to two retries for a failed sync operation. That can help with a transient write failure; it does not fix a forbidden verb, a bad manifest, or an image that never starts. Also distinguish operation retries from refreshes: continuing to compare an Application does not mean automated sync will keep retrying the same failed revision indefinitely.

### Diagnose Queueing Before Adding Workers

At scale, many refreshes can compete for repository fetches, manifest rendering, and Kubernetes API capacity. Large merges across many Applications can create bursts even when periodic checks are spread out. If a release is late, first ask whether Argo CD has seen the commit, then whether it has rendered it, applied it, and observed a healthy rollout. Those are four different delays.

If repo-server logs show render timeouts, raising sync concurrency is unlikely to help. If the Kubernetes API is throttling requests, more concurrent writes can make the backlog worse. If the new Pod is pending because there is no room for the surge replica, neither controller setting solves it. Use the Application status, component logs, and Pod events to identify the wait before changing worker counts or forcing refreshes.

**Key points**
- Self-healing restores declared fields; pruning deletes tracked objects removed from Git.
- Give independently controlled fields, such as autoscaled replicas, one owner.
- `PruneLast` orders deletion; it does not validate consumer compatibility.
- Diagnose whether the delay is in rendering, queueing, API writes, or workload startup.

## What GitOps with Argo CD Is NOT

### A Build Pipeline

A build pipeline compiles and tests Java, packages the jar, and publishes an image. Argo CD consumes the resulting release declaration. Giving it Kubernetes write access does not mean it should also have registry push access. Keeping those responsibilities separate lets you promote the exact same tested digest instead of rebuilding for each environment.

### A Transaction

A transaction commits a set of changes together or rolls them back together. An Argo CD sync is not a transaction across Kubernetes resources or external systems. One API write can succeed before another fails. A Git revert changes what Argo CD attempts next; it does not undo arbitrary side effects of running the first release.

```mermaid
flowchart LR
    A["Git revert"] --> B["Earlier image digest"]
    B -->|Sync changes the live Pod template| C["Deployment starts rollout"]
    D["Applied schema change"] --> E["Schema stays changed"]
```

1. **Git revert** restores **Earlier image digest** in the desired Deployment if the reverted commit changed that digest.
2. **Deployment starts rollout** when Argo CD syncs the **Earlier image digest** into a different live Pod template. The rollout can stall if nodes cannot obtain the image or the replacement Pods cannot become ready.
3. **Applied schema change** leads to **Schema stays changed** because rolling back a Deployment image does not reverse changes already made to the database.

Before releasing a build that writes a new schema, check whether the previous build can still run against that schema. If it cannot, an image revert may make the incident worse. Plan the database recovery or a forward fix separately.

### Proof the Ledger Works

The example probe can return `ok` even when the database is unreachable. That response is useful for learning the delivery path, not for certifying correctness. In production, follow resource health with a smoke check: a small request through the normal traffic path that exercises the behavior the release could have broken. A read of a known synthetic ledger account tells you more than a successful check of `/status`.

**Key points**
- Build once and promote the published digest; Argo CD does not build your jar.
- Sync can partially succeed, and a Git revert cannot undo database effects.
- Resource health and application behavior are separate release checks.

## Putting It All Together

Commit the production manifests with a reachable image digest before bootstrapping. In a fresh exercise cluster, confirm your `kubectl` context, create the target namespace, and register the project and Application. If the namespace is already provisioned, skip its creation. These are bootstrap writes; do not also apply `workload.yaml` by hand.

```bash
kubectl config current-context
kubectl create namespace ledger-prod
kubectl apply -f bootstrap/project.yaml
kubectl apply -f bootstrap/application.yaml
```

For the next release, the only required workload edit is the new image digest. Review it on a branch, merge it to `main`, and record the full commit ID that landed on `main`. Use that ID rather than the pull request head, which can differ after a squash merge.

```mermaid
flowchart TD
    A["Pin published digest"] --> B["Review delivery change"]
    B --> C["Merge to main"]
    C --> D["Check release in cluster"]
    D --> E["Accept release"]
    D --> F["Prepare Git revert"]
    F --> B
```

1. **Pin published digest** produces the exact manifest change for **Review delivery change**, where the reviewer can check which build will run and whether anything else changes.
2. **Review delivery change** gates **Merge to main**, which updates the branch watched by the Application.
3. **Merge to main** leads to **Check release in cluster**. Confirm that Argo CD saw the intended commit, synchronized it, and observed a healthy workload; then test the service.
4. **Check release in cluster** leads to **Accept release** when the revision, rollout, and behavior checks pass.
5. **Check release in cluster** leads to **Prepare Git revert** when you confirm the release is bad and reverting is safe. A slow comparison alone is not a reason to revert.
6. **Prepare Git revert** returns to **Review delivery change** because recovery changes production too. After merging it, verify the recovery revision the same way.

Wait for Argo CD to observe your commit before using `argocd app wait`. Otherwise that command can return successfully for the old, healthy deployment. Set `EXPECTED_REVISION` to the full commit ID recorded at merge and use an Argo CD CLI session logged in to the same installation.

```bash
: "${EXPECTED_REVISION:?Set EXPECTED_REVISION to the merged commit ID}"
kubectl -n argocd wait application/ledger-prod \
  --for=jsonpath='{.status.sync.revision}'="$EXPECTED_REVISION" \
  --timeout=300s
argocd app wait ledger-prod --sync --health --operation --timeout 300
kubectl -n argocd get application ledger-prod \
  -o jsonpath='{.status.sync.revision}{"\t"}{.status.sync.status}{"\t"}{.status.health.status}{"\n"}'
kubectl -n ledger-prod get deployment ledger-api \
  -o jsonpath='{.spec.template.spec.containers[?(@.name=="ledger-api")].image}{"\n"}'
```

Check the final revision and image against the release you meant to verify. A newer merge may have overtaken it. Then run a local smoke check. Keep the first command running in one terminal and send the request from another.

```bash
kubectl -n ledger-prod port-forward service/ledger-api 8080:80
```

```bash
curl --fail --silent --show-error http://localhost:8080/status
```

The sample returns `ok`. Port forwarding reaches a selected Pod; it does not exercise the normal production traffic path or check every replica.

If a squash-merged release is bad and safe to reverse, set `RELEASE_COMMIT` to its commit ID and open a revert pull request. If the commit mixed unrelated changes, restore only the previous digest in a new commit instead of reverting the whole change.

```bash
git fetch origin
git switch -c revert-ledger-release origin/main
git revert "$RELEASE_COMMIT" # Revert the single squash-merged release commit.
git push --set-upstream origin HEAD
```

The recovery matters when the incident review happens a week later. Git now answers what the team asked production to run, why it changed, and what restored it. Argo CD and Kubernetes status tell you whether the cluster acted on that request.

**Key points**
- Bootstrap the delivery objects once; make routine workload changes through Git.
- Verify the expected commit as well as sync, health, image, and behavior.
- Recover through a reviewed Git change when safe, and verify the recovery as a new release.
