# Deploying to Kubernetes

At 10:02, GitHub Actions reports that it pushed a new image for `orders-api`, a Spring Boot service. The deployment job runs `kubectl apply` and turns green. But customers still reach the old version. The command confirmed that Kubernetes accepted the change; it did not wait for the new version to serve traffic.

On the next release, a developer adds a wait. This time the job times out. One new instance is running, but its readiness check keeps failing, so Kubernetes leaves the healthy old instances in service. The team now has a useful failure instead of a misleading success. What it still needs is a way to identify exactly what failed.

The team changes its release contract. The build passes an image digest, a content-derived identifier, to the deploy job. The job sets that exact image on the Kubernetes Deployment, the object that describes how to run and replace copies of the application. Then it waits for that Deployment to finish replacing the old copies.

A week later, the wait succeeds but a request through the public gateway fails. That tells the team where the contract ends: Kubernetes can confirm that the replacement finished according to its own checks, but a separate request must check the path customers actually use.

**A Kubernetes rollout is the process of bringing a workload to a new version of its desired configuration by replacing its running instances.**

## What the Deployment Job Must Prove

A Pod is the unit Kubernetes schedules onto a machine. Here, each Pod runs one `orders-api` container, and the Deployment asks for three copies. The deployment job does not create those three Pods itself. It changes the desired configuration and watches Kubernetes work toward it. That ongoing comparison between what should exist and what does exist is called *reconciliation*.

```mermaid
flowchart LR
    B["Built image"] --> D["Image digest"]
    D --> T["Deployment template"]
    T --> R["Rollout check"]
    R --> S["Smoke request"]
```

1. **Built image** is the packaged Java application and its runtime. The build job pushes it to a registry, a server that stores and serves container images.
2. **Image digest** identifies the exact published content. The deploy job takes it from the build output rather than guessing which image a tag points to.
3. **Deployment template** is the part of the Deployment that describes a new Pod. The deploy job changes its image reference, giving Kubernetes a different template to run.
4. **Rollout check** waits for the Deployment to report that the replacement is complete. This catches failures that happen after the API accepts the change.
5. **Smoke request** is a small request made through a real entry point to verify one customer-facing path. It catches problems outside the Deployment, such as a gateway routing to the wrong Service.

An image tag such as `main` is a name that can be moved to different content. If the Pod template already says `orders-api:main`, pushing new content under `main` does not change that template. Applying it again need not create any Pods. Setting `imagePullPolicy: Always` does not fix that: it affects how a container start resolves the image, not whether Kubernetes starts a replacement.

```bash
# Wrong: a successful write is not a successful rollout.
kubectl -n orders set image deployment/orders-api \
  orders-api=ghcr.io/acme/orders-api:main

# Right: change the template to the exact image from the build.
kubectl -n orders set image deployment/orders-api \
  "orders-api=ghcr.io/acme/orders-api@${IMAGE_DIGEST:?set the build digest}"
kubectl -n orders rollout status deployment/orders-api --timeout=8m
```

This direct deployment model assumes one delivery system owns the live image field. If another system continuously copies deployment configuration from Git into the cluster, change the digest in Git and let that system apply it. Otherwise a successful workflow can be followed by a successful reconciliation back to the previous image. The commands in this lesson use direct deployment, not both models at once.

**Key points**
- Carry the digest from the build to the deployment; do not resolve a moving tag at deploy time.
- An accepted API write, a completed rollout, and a working customer request are three different results.
- Give one delivery system ownership of the live image field.

## Wire the Workflow to the Workload

The example uses a Deployment named `orders-api` in the `orders` namespace, a named scope for resources in the cluster. A Kubernetes Service provides a stable network address for the matching Pods. A gateway already routes `https://orders.example.com` to this Service. The Java application has Spring Boot Actuator, which supplies health endpoints, and a read-only `GET /api/version` endpoint that returns the build commit as plain text. The image build embeds the commit; the endpoint does not look it up in a mutable environment variable.

```mermaid
flowchart TD
    I["Image build job"] --> O["Digest output"]
    O -->|Consumed by| J["Deploy job"]
    E["Production environment"] -->|Approval and branch rules gate| J
    J --> K["Kubernetes API"]
    J --> G["Public gateway"]
```

1. **Image build job** builds and pushes the image. It exposes the published digest to downstream jobs.
2. **Digest output** carries the identifier from that particular build into the production workflow path.
3. **Production environment** is a GitHub Actions deployment target. Configure any required approval and branch restrictions there so they gate the job before it can run with environment credentials.
4. **Deploy job** obtains cluster credentials and uses the digest to update the existing workload. It runs one production deployment at a time within the repository.
5. **Kubernetes API** receives the image change and answers the rollout status requests. It is the control endpoint, not the public Java application.
6. **Public gateway** receives the smoke request only after the rollout wait succeeds. It forwards that request along the path customers use.

### Define the Pod Contract

A probe is a check performed by the Kubernetes agent on the machine running a Pod. A *startup probe* gives a slow-starting process time to initialize. While it has not succeeded, Kubernetes does not run the other probes. A *readiness probe* checks whether the Pod should receive regular Service traffic. A *liveness probe* checks whether restarting the container may help. In this service, liveness must not fail just because PostgreSQL is unavailable: restarting every Java process will not repair the database.

In `src/main/resources/application.yml`, enable the health groups used by the manifest. The readiness check below reports Spring Boot’s readiness state; it does not, by itself, check whether an order query will succeed.

```yaml
spring:
  application:
    name: orders-api

management:
  endpoint:
    health:
      probes:
        enabled: true
```

The platform team applies `deploy/orders-api.yml` when setting up the workload. Replace `${IMAGE_REF}` with the initial `repository@digest` before applying it. This file is a bootstrap example: do not reapply it with the initial digest after the workflow takes ownership of the image. The namespace, gateway route, and registry access for the cluster already exist. If the application uses Spring Security, allow the two probe paths on the Pod’s application port without requiring user credentials.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: orders-api
  namespace: orders
spec:
  replicas: 3
  minReadySeconds: 15
  progressDeadlineSeconds: 360
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  selector:
    matchLabels:
      app: orders-api
  template:
    metadata:
      labels:
        app: orders-api
    spec:
      terminationGracePeriodSeconds: 45
      containers:
        - name: orders-api
          image: "${IMAGE_REF}"
          ports:
            - name: http
              containerPort: 8080
          resources:
            requests:
              cpu: "500m"
              memory: "768Mi"
            limits:
              memory: "1Gi"
          startupProbe:
            httpGet:
              path: /actuator/health/liveness
              port: http
            periodSeconds: 5
            failureThreshold: 30
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: http
            periodSeconds: 5
          livenessProbe:
            httpGet:
              path: /actuator/health/liveness
              port: http
            periodSeconds: 10
---
apiVersion: v1
kind: Service
metadata:
  name: orders-api
  namespace: orders
spec:
  selector:
    app: orders-api
  ports:
    - port: 80
      targetPort: http
```

`maxSurge: 1` permits one extra replica during the rolling update. `maxUnavailable: 0` tells the Deployment not to take available capacity away during a normal replacement before it has replacement capacity. Kubernetes counts a Pod as available after it has been ready continuously for `minReadySeconds`, here 15 seconds. That interval slows down replacement; it does not delay Service routing until those 15 seconds have elapsed.

The resource requests are the amounts the scheduler uses when placing the Pod. These are example values, not sizing advice. Three steady-state replicas request `1500m` CPU and `2304Mi` memory. One additional replica asks for another `500m` and `768Mi`. Budget for that extra Pod on an eligible machine, not just for capacity summed across the cluster.

### Deploy and Check the Public Path

In the existing image workflow, the step using `docker/build-push-action@v7` has `id: push`. Expose the step’s digest as the `image` job’s `digest` output using `digest: ${{ steps.push.outputs.digest }}` under that job’s `outputs`. Add the following job under `jobs` in the same workflow. The `orders-production` runner label identifies an Ubuntu runner pool with a compatible `kubectl`, `curl`, and network access to the cluster API. The production environment provides `KUBE_CONFIG`, a kubeconfig document that tells the client which API server to contact and how to authenticate.

```yaml
deploy:
  needs: image
  runs-on: [self-hosted, linux, orders-production]
  environment: production
  timeout-minutes: 12
  permissions: {}
  concurrency:
    group: orders-api-production
    cancel-in-progress: false
  env:
    IMAGE_REPOSITORY: ghcr.io/acme/orders-api
    IMAGE_DIGEST: ${{ needs.image.outputs.digest }}
    EXPECTED_COMMIT: ${{ github.sha }}
    SMOKE_URL: https://orders.example.com/api/version
  steps:
    - name: Configure cluster access
      shell: bash
      env:
        KUBE_CONFIG_CONTENT: ${{ secrets.KUBE_CONFIG }}
      run: |
        set -euo pipefail
        umask 077
        config_path="$(mktemp "$RUNNER_TEMP/orders-kubeconfig.XXXXXX")"
        printf '%s\n' "$config_path" >> "$RUNNER_TEMP/orders-kubeconfig-path"
        printf '%s' "$KUBE_CONFIG_CONTENT" > "$config_path"
        printf 'KUBECONFIG=%s\n' "$config_path" >> "$GITHUB_ENV"
        KUBECONFIG="$config_path" kubectl config current-context

    - name: Update image and wait
      shell: bash
      run: |
        set -euo pipefail
        [[ "$IMAGE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]
        kubectl -n orders set image deployment/orders-api \
          "orders-api=${IMAGE_REPOSITORY}@${IMAGE_DIGEST}"
        kubectl -n orders rollout status deployment/orders-api --timeout=8m

    - name: Verify public version
      shell: bash
      run: |
        set -euo pipefail
        for attempt in {1..12}; do
          if actual="$(curl --fail --silent --show-error --max-time 5 "$SMOKE_URL")" \
            && [[ "$actual" == "$EXPECTED_COMMIT" ]]; then
            exit 0
          fi
          sleep 5
        done
        printf '%s\n' 'Public endpoint did not return the expected commit.' >&2
        exit 1

    - name: Remove cluster credentials
      if: ${{ always() }}
      shell: bash
      run: |
        set -euo pipefail
        path_file="$RUNNER_TEMP/orders-kubeconfig-path"
        if [[ -f "$path_file" ]]; then
          if IFS= read -r config_path < "$path_file" && [[ -n "$config_path" ]]; then
            rm -f -- "$config_path"
          fi
          rm -f -- "$path_file"
        fi
```

Use a dedicated production runner, preferably one discarded after the job. A cleanup step is useful but cannot run on a machine that disappears. Give the deployment identity `get`, `patch`, `list`, and `watch` on the named Deployment in the `orders` namespace. The rollout command's name-filtered list and watch use `metadata.name=orders-api`, so those verbs can be restricted to that resource name. Keep broader diagnostic access with operators. The workflow’s empty `permissions` map restricts its GitHub token; it does not restrict the credentials in `KUBE_CONFIG`. In production, prefer short-lived cluster credentials where the platform supports them.

The smoke test checks the commit as well as HTTP success. Configure the version response so the gateway does not cache it. Otherwise, a cached response can make the result misleading in either direction. If the build deliberately embeds a different commit than the workflow event’s commit, pass the embedded value from the build job alongside the digest.

**Key points**
- Use startup, readiness, and liveness probes to answer separate questions.
- Reserve room for the extra Pod as well as the steady-state replicas.
- Scope GitHub permissions and Kubernetes credentials separately.
- After the rollout, check an expected response through the public route.

## Under the Hood

A Deployment manages named sets of Pods called ReplicaSets. A ReplicaSet has its own Pod template and a target count. A rolling update works by increasing the count for the new template and decreasing it for the old template. Keeping those two targets separate lets Kubernetes judge the new Pods before retiring the old ones.

```mermaid
sequenceDiagram
    participant CLI as kubectl
    participant API as API server
    participant DC as Deploy controller
    participant RS as ReplicaSet controller
    participant Scheduler as kube-scheduler
    participant Node as kubelet
    CLI->>API: Read Deployment
    CLI->>API: Patch image field
    par CLI observes status
        API-->>CLI: Return updated Deployment
        CLI->>API: Read, then list and watch the named Deployment
    and Controllers reconcile independently
        API-->>DC: Deliver Deployment change
        DC->>API: Create or scale the new ReplicaSet
        API-->>RS: Deliver ReplicaSet change
        RS->>API: Create Pod objects
        API-->>Scheduler: Deliver unscheduled Pods
        Scheduler->>API: Bind Pods to nodes
        API-->>Node: Deliver assigned Pods
        Node->>API: Report Pod readiness
        API-->>RS: Deliver Pod status changes
        RS->>API: Publish ReplicaSet status
        API-->>DC: Deliver ReplicaSet status
        DC->>API: Scale down old ReplicaSet targets when allowed
        API-->>RS: Deliver target changes
        RS->>API: Delete excess old Pods
        Note over DC,Node: Replacement and status updates repeat as needed
        DC->>API: Publish Deployment status
    end
    API-->>CLI: Return or stream Deployment objects
    Note over CLI: Evaluate rollout completion locally
```

1. **kubectl → API server — Read Deployment.** `kubectl set image` reads `orders-api` so it can find the named container in the current Pod template.
2. **kubectl → API server — Patch image field.** The client submits the change. The API server authenticates the caller, checks authorization, processes the request through admission and validation, and persists an accepted update. Admission is where cluster rules can, for example, reject images from an unapproved registry.
3. **API server → kubectl — Return updated Deployment.** The response means the desired configuration was stored. At this point, a new Pod may not even exist.
4. **API server → Deploy controller — Deliver Deployment change.** The Deployment controller receives the updated object through a watch, a stream of object changes from the API. It queues the Deployment for reconciliation.
5. **Deploy controller → API server — Set new ReplicaSet target.** The controller chooses a ReplicaSet that matches the new template or creates one. With three available old replicas and room for one extra, it can initially ask for one new replica.
6. **API server → ReplicaSet controller — Deliver ReplicaSet change.** This controller watches the ReplicaSet target. It is separate from the Deployment controller because its job is maintaining a count for one template, not deciding when a version should replace another.
7. **ReplicaSet controller → API server — Create Pods.** The controller creates the missing Pod objects. These describe what to run; creating them does not pick a machine or start a process.
8. **API server → scheduler → API server → kubelet — Assign and start a Pod.** The scheduler observes the unscheduled Pod, selects an eligible node, and binds the Pod through the API. The kubelet on that node observes the assigned Pod and asks its container runtime to start it. The runtime fetches the digest-addressed image if needed.
9. **kubelet → API server — Report Pod readiness.** The kubelet runs the configured probes and reports the Pod’s condition. It can report Ready when the startup and readiness checks allow it. The 15-second availability requirement is a later decision, not part of this probe response.
10. **API server → Deploy controller — Deliver ReplicaSet status.** The ReplicaSet controller observes Pod status and reports counts for its set, including ready and available replicas. The Deployment controller sees those counts and can decide whether it has room to retire an old replica.
11. **Deploy controller → API server — Scale down old targets.** The Deployment controller lowers the target for an old ReplicaSet when the availability calculation permits it. The ReplicaSet controller removes Pods to meet that target. Scale-up, readiness, and scale-down repeat until the new template accounts for the desired replicas.
12. **Deploy controller → API server — Publish Deployment status.** Across reconciliation passes, the controller writes status counts and conditions. Those let clients distinguish a pending rollout from one that is complete or no longer making progress.
13. **kubectl → API server — Read, list, and watch the Deployment.** The second command, `kubectl rollout status`, reads the object and uses a name-filtered list and watch to observe it. It can start as soon as the patch returns, while controllers and nodes are still working, or find that the rollout has already completed.
14. **API server → kubectl — Return or stream Deployment objects.** Once the controller has observed the current generation, `kubectl` first checks whether the Deployment's `Progressing` condition reports `ProgressDeadlineExceeded`. Otherwise, it checks that `updatedReplicas` meets the desired count, `replicas` does not exceed `updatedReplicas`, and `availableReplicas` is at least `updatedReplicas`. The CLI decides whether the rollout succeeded; the API server sends no separate success message.

The work does not share a thread with the CI runner. The runner’s client performs the write and then waits on network responses. The Deployment and ReplicaSet controllers run in the Kubernetes controller manager. They keep local caches of watched objects and use work queues so workers can reconcile objects without having to finish the job inside an API notification. The scheduler and kubelets also act independently. On the node, the JVM starts as the application process in the container; it does not wait for the GitHub job to enter its status step.

A second path turns readiness into traffic. The EndpointSlice controller tracks Pods that match the Service selector and records network endpoints, including their readiness, in EndpointSlice objects. The cluster’s Service routing implementation consumes those objects. A gateway may have its own configuration update and connection timing as well. That is why a status count, a routing update, and a successful public request are related but not simultaneous.

### See It Yourself

In separate terminals, start these watches before changing the image. Use an operator identity permitted to see the resources. The first watch shows the Deployment’s summary counts. The second lets you compare new Pod creation and readiness with old Pod deletion. The third exposes the Service’s endpoint objects; inspect the YAML conditions if you need to distinguish an endpoint that is present from one that is ready.

```bash
kubectl -n orders get deployment orders-api --watch
kubectl -n orders get pods -l app=orders-api --watch
kubectl -n orders get endpointslices \
  -l kubernetes.io/service-name=orders-api --watch -o yaml
```

To see the difference between a recent API write and controller observation, compare the desired generation with the observed generation. To see the controller’s account of progress, inspect the Deployment events. You may miss the transient generation gap on a quiet cluster; the two values need not differ by the time the command runs.

```bash
kubectl -n orders get deployment orders-api \
  -o 'custom-columns=DESIRED:.metadata.generation,OBSERVED:.status.observedGeneration,UPDATED:.status.updatedReplicas,AVAILABLE:.status.availableReplicas'
kubectl -n orders describe deployment orders-api
```

**Key points**
- The API server stores intent; controllers, the scheduler, and kubelets act on it independently.
- ReplicaSets separate versions so Kubernetes can grow the new set before shrinking the old one.
- Readiness informs Service routing; availability also accounts for `minReadySeconds`.
- The CLI judges status objects, not whether a Java request worked.

## When a Rollout Goes Wrong

A rollout can stall with all old Pods healthy. That is the intended trade-off in this configuration: preserve serving capacity rather than retire an old replica for a replacement that cannot serve. The diagnostic question is not “Is Kubernetes down?” It is “Which step stopped making progress?”

```mermaid
flowchart TD
    T["Rollout has not completed"] --> P["Pod has not been assigned a node"]
    T --> I["Image cannot be pulled"]
    T --> R["Container runs but is not Ready"]
    P --> C["Check scheduling events"]
    I --> G["Check registry access and digest"]
    R --> H["Check probe events and Java logs"]
```

1. **Rollout has not completed** means the wait is still running or ended unsuccessfully. Inspect a new Pod rather than restarting the whole Deployment.
2. **Pod has not been assigned a node** is the scheduling branch. Follow **Check scheduling events** to see whether resource requests, placement rules, or another restriction is blocking placement. The `Pending` phase alone does not distinguish this from an assigned Pod waiting for its image.
3. **Image cannot be pulled** means the Pod has been assigned to a node, but the kubelet and runtime have not been able to pull the image. Follow **Check registry access and digest** to confirm that this node can pull the exact image, independent of whether CI could push it.
4. **Container runs but Pod is not Ready** calls for checking Pod conditions as well as probe events and Java logs. Startup or readiness probe failures can point to a wrong path, a secured endpoint, slow startup, or an application error. If the probes pass, check any configured Pod readiness gates.

```bash
kubectl -n orders get replicasets,pods -l app=orders-api
kubectl -n orders describe pod "${POD_NAME:?choose a new replica}"
kubectl -n orders logs "$POD_NAME" -c orders-api --tail=100
# Use the previous instance if the container restarted.
kubectl -n orders logs "$POD_NAME" -c orders-api --previous --tail=100
```

On a full cluster, zero allowed unavailability plus a one-Pod surge can stall the release: the old replicas use the only suitable capacity, and the new Pod cannot be scheduled. Reducing resource requests to make the Pod fit can move the failure from scheduling to production latency. First verify the scheduling event, then make room or change the rollout policy deliberately. Allowing one unavailable replica is a capacity decision, not a free way to make CI green.

Treat the two time limits separately. `progressDeadlineSeconds: 360` is a Deployment controller threshold for lack of progress; it is not a six-minute cap on the entire rollout. The eight-minute `kubectl` timeout bounds the client’s wait. It can expire even when the controller has made enough recent progress to avoid its own deadline. Neither timeout restores the old configuration. A Pod can become ready after the job has already failed.

On shutdown, endpoint updates and process termination are not one synchronous operation. Requests already in flight, or traffic using existing connections, can still reach a terminating process. Test graceful shutdown with traffic, including slow requests. The Pod’s 45-second grace period is a budget, not a guarantee that every request has time to finish. Align application shutdown and upstream request timeouts with that budget.

Finally, the GitHub concurrency group is scoped to the repository. It prevents two matching jobs from running together there, but it cannot lock out an operator or another delivery system. It is not a promise that every pending release deploys in order. By default the rollout status command can follow a newer rollout if one supersedes the one it was watching. Limit writers to the Deployment and check the expected commit at the gateway rather than relying on a successful wait alone.

**Key points**
- Diagnose the first stuck step: scheduling, image pull, startup, or readiness.
- A failed wait is not a rollback or proof the workload has stopped changing.
- Test shutdown and routing under traffic before trusting your grace period.
- CI concurrency limits cooperating jobs; it does not lock the cluster object.

## What a Kubernetes Rollout Is NOT

```mermaid
flowchart LR
    R["Completed rollout"] --> P["Replacement is available"]
    R -.-> A["Atomic traffic cutover"]
    R -.-> D["Database reversal"]
    R -.-> V["Business verification"]
```

1. **Completed rollout → Replacement is available** is the claim Kubernetes actually makes: the Deployment has reached its desired replacement according to the reported replica counts and availability.
2. **Completed rollout ⇢ Atomic traffic cutover** is not a guarantee. Old and new Pods may have served together while replacement was in progress.
3. **Completed rollout ⇢ Database reversal** is not part of the operation. Changing a Pod template does not change persisted database state back.
4. **Completed rollout ⇢ Business verification** is not implied by healthy replicas. The application still needs a check that exercises the behavior the release could break.

### Not an Atomic Traffic Cutover

An atomic cutover would send traffic to one version and then switch it to the other as a single logical change. A rolling update does not promise that. For a time, the same Service can send requests to both old and new Pods. Keep adjacent versions compatible on request and response formats and on the data they share. If the versions must never serve together, use a release strategy designed around that constraint instead of trying to tune probes to make overlap disappear.

### Not a Database Undo

Deployment history can help restore an earlier Pod template. It does not undo a migration that dropped a column or recover records written in a format the old code cannot read. For a column rename, add the new column first, run code that can tolerate both formats, and remove the old column in a later release after old code no longer needs it. That ordering preserves the option of redeploying the earlier code. If the database change already removed that option, rolling the image back can make the outage worse.

### Not a Business Acceptance Test

`GET /api/version` can prove that a gateway path answered with the expected build identifier. It cannot prove that placing an order calculates tax correctly, or that every gateway instance has stopped using an old connection. Keep the smoke request fast and read-only. If the release changes an important business path, add a separate bounded check that actually exercises that path and look at production error rates and latency before calling the release healthy.

**Key points**
- Rolling updates allow adjacent versions to serve at the same time.
- Reverting an image does not revert external state.
- Choose a verification request that can fail when the behavior you care about fails.

## Putting It All Together

Run this as a small release procedure with a specific artifact, a finite wait, and a clear decision about recovery. Record the previous known-good digest before changing the image. A known-good digest is one that passed your release checks, not merely whichever value the Deployment happened to contain when the job started.

```mermaid
flowchart TD
    D["Approved digest"] --> U["Update Deployment"]
    U -->|Accepted| W["Wait for replacement"]
    U -->|Rejected| E["Collect evidence"]
    W -->|Complete| S["Verify public request"]
    W -->|Failed| E["Collect evidence"]
    S -->|Expected response| M["Record and monitor"]
    S -->|Verification failed| E
    E --> C["Choose repair or restore"]
```

1. **Approved digest** identifies the exact image allowed to go to production. Keep it with the build commit and the previous known-good digest.
2. **Update Deployment** changes the image field on the live Pod template. A rejected write ends the attempt before the rollout wait.
3. **Wait for replacement** checks the Deployment within a client deadline. **Complete** moves the procedure to public verification; **Failed** moves it to evidence collection without claiming that Kubernetes stopped working.
4. **Verify public request** calls the gateway and checks for the expected commit. **Expected response** establishes that this request reached the intended build. **Verification failed** means no attempt returned the expected commit. Inspect request errors, gateway routing, caching, and application behavior before making another change.
5. **Record and monitor** records the successfully verified digest and watches service signals such as error rate and latency. A single passing response is a release checkpoint, not a monitoring period.
6. **Collect evidence** captures Deployment status, Pod events, and relevant logs before another change replaces the evidence. If the rollout failed, identify the step that stalled. If only the public request failed, compare the public path with the state inside the cluster.
7. **Choose repair or restore** is a decision, not an automatic consequence of a red job. Fix a missing registry permission or capacity problem if that is the real cause. Restore the known-good digest if the new application is at fault and persisted state remains compatible.

A deliberate restore uses the same mechanism as a forward release. Prefer the controlled deployment path for both. If an operator must act directly, stop competing deploy jobs first and use the recorded digest rather than assuming that the previous revision is the one you want.

```bash
# Restore only after checking compatibility with current database state.
kubectl -n orders set image deployment/orders-api \
  "orders-api=ghcr.io/acme/orders-api@${PREVIOUS_DIGEST:?set the known-good digest}" &&
kubectl -n orders rollout status deployment/orders-api --timeout=8m &&
actual_commit="$(curl --fail --silent --show-error --max-time 5 \
  https://orders.example.com/api/version)" &&
test "$actual_commit" = "${PREVIOUS_COMMIT:?set the known-good commit}"
```

Start with this procedure when adjacent versions can coexist and the cluster has room for a replacement Pod. If either assumption is false, fix the data compatibility or capacity constraint before treating a workflow change as the answer. The deployment job can make a failure visible sooner; it cannot make an unsafe release safe.

**Key points**
- Save the deployed digest, build commit, and previous known-good digest.
- Use the rollout wait and the public request as separate release gates.
- Recover based on the failure you observe, and verify a restore as carefully as a forward release.
