# Helm

On Monday, you deploy `orders-api`, a Java service that accepts checkout requests. You update a Deployment, check its Pods, and call it through a Service. On Tuesday, production needs three replicas instead of the two you use in staging. You now have two copies of the same YAML, and you have to compare them to find out what else differs.

You move the shared resource definitions into a chart, Helm’s package format. You put the environment-specific inputs in values files. Now you can review the same application version in both environments and see that production changes the replica count and the CPU request, not the container image or the Service port.

On Friday, a new image starts but never becomes ready to receive traffic. The upgrade command fails. Before you retry it, you need to answer three different questions: What did Helm render? Which changes did Kubernetes accept? Which version of the application is actually serving requests?

Those questions matter because Helm keeps a history of installations, but Kubernetes runs the application. A history entry can tell you what Helm intended to deploy. It cannot tell you whether an order was written correctly, and rolling back the entry cannot undo that write.

**Helm is a client-side package manager that renders a chart with supplied values, submits Kubernetes resources to the API server, and records each installed instance as a release with revision history.**

## Design the Chart Around Change

A chart contains metadata, default values, and templates. A template is a resource definition with expressions that Helm evaluates. The result is a manifest: ordinary Kubernetes YAML with the expressions replaced by concrete values. For workload changes, Helm submits Kubernetes objects built from the rendered manifests. Kubernetes does not render the chart, though Helm’s default release Secret stores a copy of the chart data.

A release is one named installation of a chart in a namespace. A namespace gives namespaced Kubernetes resources a naming boundary. Here, `orders-api` in `orders-staging` and `orders-api` in `orders-prod` are separate releases. Each has its own revision numbers. Don’t confuse a release revision with the chart version, which identifies a chart package, or `appVersion`, which describes the application version. A rollback can make revision 12 use the same chart and image as revision 10.

```mermaid
flowchart LR
    A["Chart templates"] --> C["Helm renderer"]
    B["Environment values"] --> C
    C --> D["Rendered manifests"]
    D --> E["Kubernetes API"]
```
1. **Chart templates** supply the shared resource definitions and identify the fields that may vary.
2. **Environment values** supply the inputs that differ between staging and production.
3. **Helm renderer** combines those inputs with the chart defaults and evaluates the templates.
4. **Rendered manifests** contain the concrete Kubernetes resources, such as a Deployment with three replicas.
5. **Kubernetes API** receives those resources during an install or upgrade. Rendering alone stops at **Rendered manifests**.

Expose an input when an operator has a reason to change it independently. Replica count and resource settings qualify. A Deployment selector usually does not. A selector tells the Deployment which Pods it manages; changing it on an existing Deployment is not allowed. Putting it in a values file turns an ordinary environment setting into an opportunity to request an impossible upgrade.

Keep the chart focused on one operational unit. `orders-api` and its Service belong together: you install and roll them back as a unit. A database shared by three services has a different owner and lifecycle. Putting it in each service’s chart would leave three releases trying to own infrastructure that should have one owner.

If you do use a dependency, a dependency is another chart packaged with yours. Declare it in `Chart.yaml` and commit the resulting `Chart.lock`. Run `helm dependency update ./orders-api` when you intend to resolve new versions, and `helm dependency build ./orders-api` when assembling from a committed lock. A lock records dependency versions; it doesn’t make a repository’s contents immutable. Keep the packaged chart you tested so deployment doesn’t have to fetch the dependencies again.

**Key points**
- A chart is a package, a release is an installation, and a revision is a history entry.
- Expose environment choices as values; keep resource identity under chart control.
- Package together resources you intend to own and change together.

## Build a Chart You Can Review

The example assumes you already have a Java 25 Spring Boot image that listens on port `8080` and serves `/actuator/health/readiness`. A readiness endpoint tells Kubernetes whether a running container should receive traffic. Replace `registry.example.com/platform/orders-api` with a repository your cluster can pull from. The image in this example is not supplied by Helm.

Start with `orders-api/Chart.yaml`. The chart’s `version` identifies its packaging; changing a template without changing the Java code can warrant a chart version bump. `appVersion` is descriptive metadata. It doesn’t select the container image unless your template explicitly makes that connection. This chart keeps the image tag explicit.

```yaml
apiVersion: v2
name: orders-api
description: Deploys the Java orders API
type: application
version: 0.3.0
appVersion: "2.4.1"
```

Put the common settings in `orders-api/values.yaml`. The CPU request is the amount Kubernetes accounts for when placing a Pod; the memory limit caps memory available to the container. These are example settings, not JVM sizing recommendations. Production overrides only what it needs to change.

```yaml
replicaCount: 2
image:
  repository: registry.example.com/platform/orders-api
  tag: "2.4.1"
resources:
  requests:
    cpu: "250m"
    memory: "384Mi"
  limits:
    memory: "768Mi"
```

Save this as `deploy/prod.yaml`, outside the chart. Helm merges the `resources` maps, so this overrides the CPU request without dropping the memory request or limit. Lists are different: overriding a list replaces it rather than merging entries by name. When you expose a list, document that callers need to provide the whole replacement.

```yaml
replicaCount: 3
resources:
  requests:
    cpu: "500m"
```

Add `orders-api/values.schema.json` so a quoted replica count or an empty image tag fails validation rather than making it to a release attempt. Helm validates the merged values. This schema checks the fields shown here; it doesn’t check whether a tag exists in a registry or whether the cluster has room for three Pods.

```json
{
  "type": "object",
  "required": ["replicaCount", "image"],
  "properties": {
    "replicaCount": {
      "type": "integer",
      "minimum": 1
    },
    "image": {
      "type": "object",
      "required": ["repository", "tag"],
      "properties": {
        "repository": { "type": "string", "minLength": 1 },
        "tag": { "type": "string", "minLength": 1 }
      }
    }
  }
}
```

Put shared template fragments in `orders-api/templates/_helpers.tpl`. `define` names a fragment, and `include` renders it using the context you pass. Templates can share a name space with dependency templates, so prefix the fragment name with the chart name. Here the selector values stay constant across chart versions and across application versions.

```gotemplate
{{- define "orders-api.selectorLabels" -}}
app.kubernetes.io/name: orders-api
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end -}}
```

Save the valid YAML below as a starting point for `orders-api/templates/deployment.yaml`. Then apply the template substitutions in the next block. Showing the base YAML first makes the connection between the Deployment selector and the Pod labels visible before introducing indentation expressions.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: orders-api
spec:
  replicas: 2
  selector:
    matchLabels:
      app.kubernetes.io/name: orders-api
      app.kubernetes.io/instance: orders-api
  template:
    metadata:
      labels:
        app.kubernetes.io/name: orders-api
        app.kubernetes.io/instance: orders-api
    spec:
      containers:
        - name: orders-api
          image: "registry.example.com/platform/orders-api:2.4.1"
          ports:
            - name: http
              containerPort: 8080
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: http
          resources:
            requests:
              cpu: "250m"
              memory: "384Mi"
            limits:
              memory: "768Mi"
```

The substitutions make the resource name release-specific, read the mutable settings from `.Values`, and render both selector label sets from the same helper. `nindent` adds a newline and then indents the inserted text. `toYaml` serializes the resources map to YAML before that indentation is applied.

```diff
 metadata:
-  name: orders-api
+  name: {{ .Release.Name | quote }}
 spec:
-  replicas: 2
+  replicas: {{ .Values.replicaCount }}
   selector:
     matchLabels:
-      app.kubernetes.io/name: orders-api
-      app.kubernetes.io/instance: orders-api
+      {{- include "orders-api.selectorLabels" . | nindent 6 }}
   template:
     metadata:
       labels:
-        app.kubernetes.io/name: orders-api
-        app.kubernetes.io/instance: orders-api
+        {{- include "orders-api.selectorLabels" . | nindent 8 }}
     spec:
       containers:
         - name: orders-api
-          image: "registry.example.com/platform/orders-api:2.4.1"
+          image: {{ printf "%s:%s" .Values.image.repository .Values.image.tag | quote }}
@@
           resources:
-            requests:
-              cpu: "250m"
-              memory: "384Mi"
-            limits:
-              memory: "768Mi"
+            {{- toYaml .Values.resources | nindent 12 }}
```

Save this as `orders-api/templates/service.yaml`. The Service provides a stable address for the matching Pods. Its `targetPort` refers to the container port named `http`, so there’s no second copy of `8080` to keep in sync.

```gotemplate
apiVersion: v1
kind: Service
metadata:
  name: {{ .Release.Name | quote }}
spec:
  selector:
    {{- include "orders-api.selectorLabels" . | nindent 4 }}
  ports:
    - name: http
      port: 80
      targetPort: http
```

```mermaid
flowchart LR
    A["Selector helper"] --> B["Deployment selector"]
    A --> C["Pod template labels"]
    A --> D["Service selector"]
    B --> E["Deployment's ReplicaSets"]
    C --> E
    E --> P["Pods created for the release"]
    P --> M["Pods matching the Service selector"]
    D -->|Selects by label| M
    M -->|Pod readiness| F["Ready endpoints"]
```
1. **Selector helper** emits the chart name and release name as labels.
2. **Deployment selector** uses those labels to identify the ReplicaSets the Deployment manages.
3. **Pod template labels** carry the same pair into the ReplicaSet’s Pod template.
4. **Deployment’s ReplicaSets** create Pods with those labels, so the Pods match the **Service selector**.
5. **Service selector** matches any Pod in its namespace with the required labels, regardless of who owns the Pod.
6. **Ready endpoints** come from matching Pods. A matching Pod that fails readiness is not an ordinary ready backend for this Service.

Render the chart before deploying it. The first command checks the chart with production inputs; the second writes the concrete resources so you can review names, selectors, the image, and the resource settings. The third sends those resources to the API server for a dry run. That checks them against the target cluster without persisting them, but it uses `kubectl apply` semantics, not Helm’s release or upgrade logic.

```bash
helm lint ./orders-api -f deploy/prod.yaml

helm template orders-api ./orders-api \
  --namespace orders-prod -f deploy/prod.yaml > rendered-prod.yaml

kubectl --namespace orders-prod apply \
  --dry-run=server -f rendered-prod.yaml
```

Run the server check against an existing namespace. If the chart renders Secrets, treat the rendered file as sensitive: don’t commit it or upload it as an ordinary build artifact. Linting and rendering give useful feedback without a cluster. Neither shows whether your Java application can start.

**Key points**
- Review the rendered manifests as well as the templates.
- Use a schema to reject invalid inputs before submitting resources.
- Keep selectors stable and generate matching labels from one helper.
- A server dry run checks API acceptance, not whether the application works.

## Under the Hood

Consider `helm upgrade orders-api ./orders-api -n orders-prod -f deploy/prod.yaml --wait --timeout 10m`. Assume there is a prior deployed release and this chart contains only the Deployment and Service shown here. There are no hooks, which are resources marked for execution at a release lifecycle event. There is also no cluster lookup in the templates, so they don’t need to read live objects while rendering.

```mermaid
sequenceDiagram
    participant H as Helm
    participant E as Renderer
    participant A as API server
    participant C as Controllers
    H->>A: Read release history
    H->>E: Render chart and values
    E-->>H: Return manifests
    H->>A: Store pending revision
    H->>A: Submit resource changes
    par Kubernetes reconciles accepted changes
        A-->>C: Deliver desired-state changes on watches
        C->>A: Reconcile workload objects and report status
    and Helm completes the upgrade attempt
        A-->>H: Return request outcomes
        opt Resource updates succeed
            H->>A: Observe readiness
            A-->>H: Return resource state and status
        end
        H->>A: Record release outcome
    end
```
1. **Helm** reads release history from the **API server** to choose the deployed baseline and determine the next revision number.
2. **Helm** gives the **Renderer** the chart and effective values, along with release context such as the name and namespace.
3. **Renderer** returns the evaluated manifests to **Helm**. There is still no new workload state at this point.
4. **Helm** stores a pending revision through the **API server** so the attempt has a history entry before its workload changes are submitted.
5. **Helm** submits the resource changes to the **API server**, which can accept or reject each resource independently.
6. **Controllers** can start reconciling each accepted change as soon as it is stored, without waiting for the rest of Helm’s requests.
7. **Controllers** report rollout status through the **API server** as the workload progresses.
8. If the resource updates succeed, **Helm** observes readiness through the **API server** because the command uses `--wait`. This can overlap with controller work. A failed resource update skips this readiness phase.
9. **Helm** records the release outcome through the **API server**, marking the new revision deployed on success or failed on an error it can record. Controllers can continue reconciling accepted changes after Helm exits.

The Helm command is a Go process running on your machine or in CI. With the default release storage driver, it uses Kubernetes Secrets in the release namespace to store records. Each record includes release metadata and status, the chart, the release’s supplied configuration, and the rendered manifest. The revision is Helm history, not a pointer to a Kubernetes Deployment revision. The workload and its release record are separate API objects; deleting one does not automatically delete the other.

The renderer uses Go’s `text/template` engine and a tree of values assembled from maps, lists, and scalar values such as strings and integers. Helm layers the input files and explicit overrides over chart defaults and then validates the effective values against the schema. It supplies data such as `.Values` and `.Release` to template execution. The `include`, `quote`, and `toYaml` expressions in this chart produce text. There is no template execution in the JVM, the Pod, or the API server.

After rendering, Helm prepares the resource changes. In this example, Helm uses the deployed revision’s manifest as the upgrade baseline, even if a newer failed revision exists. The new manifest describes the desired update, and live API objects can differ from both manifests. The exact update and field-ownership behavior depends on the apply mode. In particular, don’t infer it from the `kubectl apply --dry-run=server` check above. One invariant is more important to an operator: these updates are not a multi-object transaction. If the API accepts a Service change and rejects a Deployment update, the Service change can remain.

The API server checks permissions and validates the requests. Admission controls can further check or alter submitted objects before they are stored. Once a new Pod template is accepted, the Deployment controller works through a ReplicaSet, which maintains Pods for that template. The scheduler assigns Pods to nodes, and the kubelet on each node starts the containers and runs their probes. Those components keep working independently of the machine that invoked Helm. Your Java process begins only when the kubelet starts the container, not when Helm writes the Deployment.

`--wait` makes the Helm invocation observe Kubernetes readiness rather than returning as soon as the resources are accepted. `--timeout 10m` bounds the covered Kubernetes waits; don’t treat it as a guaranteed ten-minute wall-clock limit for every phase of a release operation. Readiness is the result of Kubernetes conditions and the probes you defined. It is not a test checkout. If the new pods never become ready, Helm can report failure while the Deployment still asks for the new image and old Pods continue serving, depending on rollout progress. If the CI process is killed before it can write the outcome, the release can be left pending while Kubernetes continues the rollout.

### See It Yourself

Start from a successful staging install. Change the image tag to another published tag in staging, run the upgrade in one terminal, and watch the workload from another. Keep the debug output private if your own chart includes secret material.

```bash
helm upgrade orders-api ./orders-api -n orders-staging \
  --set-string image.tag=2.4.2 --wait --timeout 10m --debug
```

```bash
kubectl get pods -n orders-staging \
  -l app.kubernetes.io/instance=orders-api --watch
```

After the command finishes, compare three views. History shows attempts and their outcomes. `helm get manifest` shows what Helm stored for a revision; pass `--revision` to inspect a specific entry. `kubectl get deployment` shows the current API object, including server-populated fields and status. Listing the storage Secrets by name lets you see that revisions are separate objects without dumping their contents.

```bash
helm history orders-api -n orders-staging
helm get manifest orders-api -n orders-staging
kubectl get deployment orders-api -n orders-staging -o yaml
kubectl get secrets -n orders-staging -l owner=helm,name=orders-api
```

**Key points**
- Helm renders in the client; Kubernetes starts and monitors the containers.
- With the default Secrets driver, the Secret holding a release revision is separate from the workload objects it describes.
- `--wait` observes Kubernetes readiness; it does not verify business behavior.
- A failed or interrupted command can leave accepted changes in the cluster.

## Operate Upgrades Under Load

The first production mistake is deploying an ambiguous set of inputs. `--reuse-values` carries forward values from the previous release and merges new overrides. That can be useful for an intentional patch, but it is a poor default for a pipeline meant to declare all environment inputs. An old emergency replica override or feature flag can persist even though it has disappeared from your deployment files.

```bash
# Wrong for a declarative pipeline: carry forward old release overrides.
helm upgrade orders-api ./orders-api -n orders-prod \
  --reuse-values --set-string image.tag=2.4.2

# Prefer: start from chart defaults and apply the reviewed production inputs.
helm upgrade --install orders-api ./orders-api -n orders-prod \
  --reset-values -f deploy/prod.yaml --wait --timeout 10m
```

In the second command, the new image belongs in the reviewed chart defaults or production values file. Use a tag your registry prevents from being overwritten, or define a chart input for an image digest, which identifies the image by content. If someone overwrites the tag without changing the Pod template, the Deployment has no new template to roll out. Later, a restarted Pod could pull different code under the same tag while another Pod continues running the old code.

The second mistake is putting a version in a selector. A version belongs in image metadata or in an informational label that isn’t used for matching. The Deployment selector must survive an upgrade, and the Service selector should continue matching both old and new Pods during a normal rollout.

```gotemplate
{{- define "orders-api.badSelectorLabels" -}}
app.kubernetes.io/name: orders-api
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }} {{/* Wrong in a selector: its value can change when appVersion changes. */}}
{{- end -}}

{{- define "orders-api.stableSelectorLabels" -}}
app.kubernetes.io/name: orders-api
app.kubernetes.io/instance: {{ .Release.Name | quote }} {{/* Stable for this release. */}}
{{- end -}}
```

Under load, an upgrade needs spare capacity. During a rolling update the old and new replicas may coexist. A namespace quota can reject new Pods, or the scheduler can leave them pending if no node can meet their requests. A larger Helm timeout buys observation time; it does not create CPU capacity. If Pods do start, a shared dependency can become the bottleneck: new Java processes may open database connections while old processes still hold theirs. Look at scheduling events, container state, probe results, and downstream load before deciding whether a longer wait would help.

```mermaid
flowchart TD
    A["Upgrade times out"] --> B{"New Pods ready?"}
    B -->|No| C["Inspect Pods and events"]
    B -->|Yes| D["Inspect other waited resources"]
    C --> E["Choose repair or rollback"]
    D --> E
    E --> F["Verify live traffic"]
```
1. **Upgrade times out** means Helm hit a wait limit, not that Kubernetes reverted the accepted changes.
2. **New Pods ready?** asks you to check the current cluster state; it may have changed since Helm returned.
3. On **No**, **Inspect Pods and events** to separate unscheduled Pods, image pull failures, container crashes, and failed readiness checks.
4. On **Yes**, **Inspect other waited resources** and the timing: the Pods may have become ready late, or another resource may explain why Helm was still waiting.
5. On either branch, **Choose repair or rollback** after checking release history, live resources, and whether the old code can still run against current data.
6. **Verify live traffic** with a real request and service metrics. A successful Helm command is not enough evidence that checkout works.

```bash
helm status orders-api -n orders-prod
helm history orders-api -n orders-prod
kubectl get pods -n orders-prod \
  -l app.kubernetes.io/instance=orders-api -o wide
kubectl get events -n orders-prod --sort-by=.metadata.creationTimestamp
```

Serialize deployments per release and namespace. Two CI jobs both trying to change `orders-prod/orders-api` are competing owners, even if Helm rejects one because an operation is already pending. When history shows a pending attempt, first check whether its original job is still running and then inspect live resources. Don’t delete its storage Secret just to clear an error: that removes recovery evidence without touching any Pods.

**Key points**
- Make release inputs explicit; don’t carry old overrides forward by accident.
- Keep versions out of selectors and use immutable image references.
- Diagnose capacity and readiness failures before increasing timeouts.
- Allow one deployment operation at a time per release and namespace.

## What Helm Is NOT

```mermaid
flowchart TD
    A["Release operation"] --> B["Stored release revision"]
    A --> C["Workload change"]
    C --> D["Application writes"]
    E["Helm rollback"] --> B
    B --> F["Prior manifest reapplied"]
    F --> C
```
1. **Release operation** creates a **Stored release revision** describing the intended release.
2. **Release operation** also submits a **Workload change** to Kubernetes.
3. **Workload change** can start application code that makes **Application writes** outside Helm’s release storage.
4. **Helm rollback** reads a **Stored release revision** that you choose from history.
5. The stored revision supplies the manifest for **Prior manifest reapplied**; Helm records the rollback as a new revision.
6. **Prior manifest reapplied** produces another **Workload change**. It does not reverse **Application writes**.

### Not a Reconciliation Loop

Reconciliation is repeated work to bring live state back to desired state. Helm performs an operation when invoked; it does not keep running to correct drift. If someone scales `orders-api` manually after a deploy, Helm’s stored manifest can still say three replicas while the live Deployment says five. The Deployment controller works from the live spec, not from Helm’s stored YAML.

```bash
# Compare recorded intent with live state after a suspected manual change.
helm get manifest orders-api -n orders-prod
kubectl get deployment orders-api -n orders-prod \
  -o jsonpath='{.spec.replicas}{"\n"}'
```

### Not a Database Rollback

A Helm rollback uses the target revision’s stored manifest as the basis for a new release operation. It does not undo database writes, messages already published, or an incompatible schema change. Putting a database migration in a Helm hook changes when it runs, not whether its effects can be undone. Design schema changes so both application versions can run during the rollout: add the new column first, move the application over, and remove the old column only after the old version is no longer a rollback target.

```bash
# Select a tested, compatible revision from history before rolling back.
helm history orders-api -n orders-prod
helm rollback orders-api 7 -n orders-prod --wait --timeout 10m
```

The `7` is an example, not “the previous good release.” A failed revision can be between you and the last known-good one. Verify the target image and its data compatibility before selecting it.

### Not a Secret Manager

A value is an input to rendering, not a safe place to put a credential. Helm’s default storage uses Kubernetes Secrets, but the release record can also include both the value you supplied and its rendered form. Someone with access to that record may be able to read both. Avoid supplying a database password with `--set`, which can also expose it in shell history or CI logs. Reference a Secret the platform provisions separately instead. This fragment belongs inside the chart’s container definition; the Secret must exist in the workload namespace.

```yaml
env:
  - name: SPRING_DATASOURCE_PASSWORD
    valueFrom:
      secretKeyRef:
        name: orders-db-credentials
        key: password
```

**Key points**
- Helm records intent; it doesn’t continuously reconcile live state.
- Rollback reapplies a prior resource definition; it doesn’t undo application side effects.
- Pass references to credentials, not credential contents, through the chart.

## Putting It All Together

Build the chart once, deploy the resulting package to staging, and promote that same package to production. Staging uses the defaults; production adds `deploy/prod.yaml`. In a pipeline, keep the packaged chart and record the exact production values used alongside the deployment. If the files differ between the render step and the upgrade step, you haven’t actually reviewed what you deploy.

```mermaid
flowchart LR
    A["Package chart"] --> B["Deploy to staging"]
    B --> C["Check Pod HTTP and smoke-test staging checkout"]
    C --> D["Render production inputs"]
    D --> E["Upgrade production"]
    E --> F["Check production traffic"]
```
1. **Package chart** creates one artifact containing the templates, defaults, and values schema you intend to promote.
2. **Deploy to staging** installs or upgrades that artifact with staging inputs and waits for Kubernetes readiness.
3. **Check Pod HTTP and smoke-test staging checkout** checks that a selected Pod answers HTTP, then verifies a checkout through the normal staging request path.
4. **Render production inputs** uses the same artifact with the production overrides so reviewers can see the changes that will go to production.
5. **Upgrade production** submits the reviewed package and values and waits for readiness.
6. **Check production traffic** verifies application behavior after the upgrade, independently of what Helm reports.

These commands assume both namespaces already exist. First package the chart and deploy it to staging. `kubectl port-forward` uses the Service to select a Pod, then forwards local connections directly to that Pod. Run `curl` in a second terminal while the forward is active. This checks one Pod’s HTTP response, not Service forwarding or checkout. Run a separate smoke test through the normal staging route with a test account and verify that the expected order can be read back.

```bash
helm package ./orders-api

helm upgrade --install orders-api ./orders-api-0.3.0.tgz \
  -n orders-staging --reset-values --wait --timeout 10m

kubectl port-forward -n orders-staging service/orders-api 18080:80
```

```bash
curl --fail --show-error http://localhost:18080/actuator/health/readiness
```

For production, render the same archive using the production namespace and reviewed values. Check the image, selectors, requests, and intended replica count. Run the server dry run and then submit the release. Avoid piping a cluster dry run directly into the deployment decision: it can tell you the API accepts the request, but not whether the new JVMs will fit beside the old ones or whether the database can handle the overlap.

```bash
helm template orders-api ./orders-api-0.3.0.tgz \
  -n orders-prod -f deploy/prod.yaml > rendered-prod.yaml

kubectl apply -n orders-prod --dry-run=server -f rendered-prod.yaml

helm upgrade --install orders-api ./orders-api-0.3.0.tgz \
  -n orders-prod --reset-values -f deploy/prod.yaml --wait --timeout 10m

helm history orders-api -n orders-prod
```

Once production is serving the new image, run a production-safe smoke check and watch request errors and latency. If readiness fails or errors rise, use history to identify the last working revision, inspect the live workload, and confirm data compatibility before rolling back. The goal isn’t a clean Helm exit. It’s a release you can explain and recover under load: known inputs, a recorded revision, visible live state, and a working checkout.

**Key points**
- Promote the same tested chart package and application image.
- Review the rendered production resources before applying them.
- Verify requests after readiness, and choose rollback targets from evidence.
