# Scheduling, Affinity and Disruption Budgets

The `invoice-api` team runs six replicas, each a Pod with its own Java process. The team expects a worker machine to be replaceable without customers noticing. Then one worker fails, and four replicas disappear together. Six copies of the application did not mean six independent places for it to run.

The team reacts by telling Kubernetes to put exactly two replicas in each of three zones. A zone is an infrastructure location that can fail separately from the others. The new rule looks good on a healthy cluster. During a zone outage, however, replacement Pods sit unassigned while healthy workers elsewhere still have room.

A week later, a different problem stalls maintenance. An operator tries to drain a worker: stop placing new Pods there and evict the existing ones so they can be replaced elsewhere. The first eviction succeeds. The next is refused because the replacement Java process has not become ready to serve traffic.

The solution is to separate three decisions. Decide which workers may run the application, which placements are better than others, and how many healthy replicas a maintenance operation may take away. Each decision has a different owner and a different failure mode.

**Scheduling assigns Pods to eligible workers, affinity expresses placement rules or preferences, and a PodDisruptionBudget limits how much healthy capacity the Eviction API may voluntarily remove.**

## Decide What Must Be True

A Kubernetes Node represents a worker available to run Pods. A label is a key-value pair attached to an object. The scheduler can use labels on Nodes to answer questions such as “Is this worker in the applications pool?” and labels on Pods to answer questions such as “Are other invoice replicas already here?”

Start with requirements. If `invoice-api` is approved to run only on workers labeled `workload-pool=apps`, use required node affinity. No matching label means no placement. Use a requirement only when leaving the Pod unassigned is better than running it on a worker that violates the rule.

Next, decide what should happen when there is a choice. For this service, prefer a worker without another invoice replica, but allow co-location when the alternatives are worse. Pod anti-affinity expresses that preference. Unlike node affinity, it evaluates the placement of other Pods, not just labels attached to the candidate Node.

Finally, decide what “spread out” means. A topology domain is the set of Nodes that share a label value, such as all Nodes labeled `topology.kubernetes.io/zone=zone-a`. A topology spread constraint compares the number of matching Pods across domains. Its `maxSkew` describes the desired or allowed imbalance, depending on whether the constraint is soft or hard.

```mermaid
flowchart TD
    P["Unassigned invoice Pod"] --> F["Filter by requirements"]
    F -->|"No eligible Node"| W["Wait for another attempt"]
    F -->|"One feasible Node"| B["Bind to a chosen Node"]
    F -->|"Multiple feasible Nodes"| S["Score by preferences"]
    S --> B
```
1. The `Unassigned invoice Pod` exists in the API but has no worker.
2. `Filter by requirements` removes Nodes that fail hard rules, including the application-pool rule or resource fit.
3. If there is no eligible Node, `Wait for another attempt` leaves the Pod unassigned. A later change, such as a new Node or freed capacity, can make placement possible.
4. If exactly one feasible Node remains, the scheduler selects it without scoring. If multiple feasible Nodes remain, `Score by preferences` ranks them. A Node with fewer nearby invoice replicas can score better, but other enabled scoring rules also matter.
5. `Bind to a chosen Node` records the assignment. Scheduling does not start the Java process or wait for it to serve traffic.

There is a fourth placement mechanism you will see on shared clusters. A taint on a Node repels Pods that lack a matching toleration. A toleration permits placement on that Node; it does not attract the Pod there. To reserve a pool for a workload, operators can use a taint to keep other workloads out and required node affinity to keep the intended workload in. Neither mechanism creates capacity.

**Key points**
- Make a rule hard only if violating it is worse than leaving a Pod unassigned.
- Node affinity looks at Node labels; Pod anti-affinity looks at other Pods.
- Topology spread compares counts across domains rather than asking only whether a peer is present.

## Configure the Java Workload

Assume an existing namespace named `billing`, labeled application workers across three zones, and a published Spring Boot image that listens on port `8080`. The image must include Spring Boot Actuator, which exposes health endpoints. Enable the readiness endpoint in the application's `application.yml`:

```yaml
management:
  endpoint:
    health:
      probes:
        enabled: true
```

Readiness is Kubernetes' record of whether a Pod can serve traffic. The readiness probe below asks Spring Boot for that signal. The disruption budget uses the Pod's `Ready` condition, not a count of JVMs or of containers with running processes. If you customize readiness to include dependencies, check that it reflects whether taking another replica away would make things worse.

Save the workload as `invoice-api.yaml`, replacing the example image with your published image. The CPU request of `750m` means three quarters of one CPU. The memory request of `768Mi` means 768 mebibytes. Requests are the amounts the scheduler accounts for when checking whether a Pod fits; these values are examples, not Java sizing advice.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: invoice-api
  namespace: billing
spec:
  replicas: 6
  selector:
    matchLabels:
      app: invoice-api
  template:
    metadata:
      labels:
        app: invoice-api
    spec:
      affinity:
        nodeAffinity:
          requiredDuringSchedulingIgnoredDuringExecution:
            nodeSelectorTerms:
              - matchExpressions:
                  - key: workload-pool
                    operator: In
                    values: [apps] # No other pool is eligible.
        podAntiAffinity:
          preferredDuringSchedulingIgnoredDuringExecution:
            - weight: 80
              podAffinityTerm:
                labelSelector:
                  matchLabels:
                    app: invoice-api
                topologyKey: kubernetes.io/hostname
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: ScheduleAnyway # Prefer balance without requiring it.
          labelSelector:
            matchLabels:
              app: invoice-api
      containers:
        - name: invoice-api
          image: registry.example.com/billing/invoice-api:1.4.0
          ports:
            - name: http
              containerPort: 8080
          resources:
            requests:
              cpu: 750m
              memory: 768Mi
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: http
```

The node affinity rule uses `requiredDuringSchedulingIgnoredDuringExecution`. The last part matters: if you remove `workload-pool=apps` after a Pod is assigned, this rule does not evict that Pod. It applies when scheduling a new Pod. Changing the Deployment template can replace Pods through a rollout; relabeling a Node is not a rollout.

The two preferences measure different things. The anti-affinity term prefers not to share a `kubernetes.io/hostname` domain with another invoice Pod. With no explicit namespace settings, this term matches peers in the incoming Pod's namespace. The zone spread constraint prefers putting Pods in zones with fewer matching replicas. `ScheduleAnyway` means `maxSkew: 1` is not an enforced upper bound. Neither `weight: 80` nor `maxSkew: 1` guarantees a particular layout.

```mermaid
flowchart TD
    P["Invoice Pod"] --> N["Apps pool required"]
    N --> H["Different hostname preferred"]
    N --> Z["Fewer invoice Pods in the zone preferred"]
    H --> C["Combined placement score"]
    Z --> C
```
1. The `Invoice Pod` carries the Deployment template's rules and `app: invoice-api` label.
2. `Apps pool required` excludes Nodes outside that pool, even if they have free capacity.
3. `Different hostname preferred` makes it less attractive to place the Pod on a Node whose hostname domain already contains a matching peer.
4. `Fewer invoice Pods in the zone preferred` gives the scheduler a separate reason to favor a less populated zone.
5. `Combined placement score` incorporates both preferences with the scheduler's other enabled scores. Neither preference gets the final decision by itself.

Save the maintenance policy as `invoice-api-pdb.yaml`. The PodDisruptionBudget, or PDB, selects Pods by label within its own namespace. It does not place them. With six healthy replicas, this policy permits one healthy eviction at a time until health recovers.

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: invoice-api
  namespace: billing
spec:
  minAvailable: 5 # Keep at least five healthy replicas during eviction.
  selector:
    matchLabels:
      app: invoice-api
```

Before applying, check that the intended workers actually carry both topology labels. A policy written around zones and hostnames is not dependable if those labels are missing or inconsistent. Then check placement and the budget's live status separately.

```bash
kubectl get nodes -L workload-pool,topology.kubernetes.io/zone,kubernetes.io/hostname
kubectl apply -f invoice-api.yaml -f invoice-api-pdb.yaml
kubectl -n billing get pods -l app=invoice-api -o wide
kubectl -n billing get pdb invoice-api
```

**Key points**
- Require the approved pool; keep hostname and zone separation soft if recovery matters more than perfect balance.
- Put the same workload label in the Pod template and the PDB selector.
- Verify the actual Node labels, Pod placements, and PDB status after applying the manifests.

## Under the Hood

### From Deployment to Node

Not every part of this YAML is consumed by the same component. The API server stores the Deployment. The Deployment controller creates or updates a ReplicaSet, which is the object responsible for maintaining a desired number of Pod copies. The ReplicaSet controller creates Pods from the template. Only then does the scheduler have something to place.

In a default cluster, `kube-scheduler` watches the API for Pods that use its scheduler profile and have no assigned Node. It does not fetch the Deployment and interpret its template independently. It sees the rules, resource requests, and labels on each actual Pod.

```mermaid
sequenceDiagram
    participant Api as API server
    participant Ctl as Controllers
    participant Sch as Scheduler
    participant K as Kubelet
    participant J as Java
    Api-->>Ctl: Deployment observed
    Ctl->>Api: Create ReplicaSet and Pods
    Api-->>Sch: Unassigned Pod observed
    Sch->>Sch: Filter Nodes
    opt Multiple feasible Nodes remain
        Sch->>Sch: Score feasible candidates
    end
    Sch->>Api: Bind Pod to Node
    Api-->>K: Assigned Pod observed
    K->>J: Start via container runtime
    K->>J: Check readiness endpoint
    K->>Api: Update Pod readiness
```
1. The `API server` exposes the stored Deployment through a watch, a stream of object changes. The `Controllers` observe it and start reconciling the requested state.
2. The `Controllers` create the ReplicaSet and its Pods through the `API server`. The diagram groups the Deployment and ReplicaSet controllers, but they act on different objects.
3. The `Scheduler` observes an unassigned Pod through the `API server` and considers it for placement.
4. The `Scheduler` filters Nodes first. It can select a sole feasible Node without scoring; with multiple feasible candidates, it uses the enabled scores to rank them. Scoring cannot make a rejected Node feasible.
5. The `Scheduler` sends the binding to the `API server`, recording the Node chosen for the Pod.
6. The `Kubelet`, the agent on that Node, observes the assigned Pod through the `API server`. The scheduler does not call it directly.
7. The `Kubelet` asks the container runtime to start the container, which launches `Java`.
8. The `Kubelet` calls the readiness endpoint exposed by `Java`. Starting the process and passing readiness are separate events.
9. The `Kubelet` reports the Pod's readiness to the `API server`. Other components, including the disruption controller, can now use that status.

At scheduler startup, Kubernetes builds the scheduling profile and initializes its plugins, the components that implement particular placement checks or scoring rules. The scheduler keeps an in-memory cache of Node and assigned-Pod information fed by API watches. It also keeps queues for Pods waiting for scheduling, including Pods held back after a failed attempt. Those structures let it check many candidates without asking the API server for every Node on every attempt.

For an individual Pod, the scheduling framework takes a snapshot of the Node information for the scheduling cycle. The `NodeAffinity` plugin checks the required application-pool label. `NodeResourcesFit` checks whether the new requests fit alongside requests already accounted for, against each Node's allocatable resources. Allocatable is the capacity Kubernetes makes available to Pods. Low live CPU usage does not make a Node fit if the CPU is already allocated through requests.

For the rules in this Deployment, `InterPodAffinity` contributes the preferred anti-affinity score, and `PodTopologySpread` contributes the soft zone spread score. The scheduler can evaluate Nodes in parallel and may stop filtering once it finds enough feasible candidates. It combines enabled plugin scores rather than treating the anti-affinity weight as an absolute priority. A scheduling cycle selects a Node for one Pod; binding work can overlap with later scheduling cycles.

Before binding completes, the scheduler assumes the Pod is on the chosen Node in its cache. That assumption reserves its place for subsequent scheduling calculations without waiting for the API watch to report the completed binding. It is not a guarantee that the Pod starts. An image pull can fail, or the readiness probe can fail after the container starts. In both cases, the Pod can have a Node assignment without adding healthy capacity.

### From Drain to Eviction

A drain normally uses the Eviction API for eligible Pods. An eviction is a request to remove a particular Pod, subject to policy. This is not a second opinion from the scheduler: the API server handles the request, while the disruption controller keeps the budget's status current from the Pod and workload state it observes.

The controller tracks values including `currentHealthy`, `desiredHealthy`, and `disruptionsAllowed`. With six healthy invoice Pods and `minAvailable: 5`, the healthy surplus is one. If this surplus is consumed by an eviction, the next healthy eviction can receive HTTP `429 Too Many Requests`. In this context, `429` can mean the budget cannot admit the eviction now, not that the API server is overloaded.

To avoid admitting two simultaneous evictions against the same allowance, eviction handling updates PDB status before it proceeds with deletion. The status records accepted disruptions that the controller has not yet observed in Pod state. Without that accounting, two requests could both see the same ready replica count and spend the same surplus. Once the Pod starts terminating, the controller does not count it as healthy for the budget even if its process is still running.

An accepted eviction starts Pod termination. The ReplicaSet controller creates a replacement to maintain its desired replica count, and that replacement goes through scheduling and startup independently. There is no promise that it can be placed, pull its image, or become ready. The budget only allows another healthy eviction once the controller observes enough healthy Pods again.

### See It Yourself

Use a disposable cluster or a dedicated training worker. In one terminal, watch placement and readiness. In another, watch the budget. Then drain a worker hosting an invoice replica as shown in the next section. Compare when the replacement gets a Node with when it becomes ready and the allowance returns.

```bash
kubectl -n billing get pods -l app=invoice-api -o wide --watch
kubectl -n billing get pdb invoice-api --watch
```

If the replacement stays unassigned, describe that Pod and read the `FailedScheduling` event in its Events section. If it has a Node but is not ready, inspect its probe and container events instead. The budget tells you whether you can remove more capacity; it does not diagnose why healthy capacity failed to return.

Set `POD` to the replacement Pod's name, then run:

```bash
kubectl -n billing describe pod "$POD"
kubectl -n billing describe pdb invoice-api
```

**Key points**
- The scheduler binds Pods; the kubelet starts containers and reports readiness.
- Resource fit uses requests and allocatable capacity, not live utilization.
- Eviction admission accounts for accepted disruptions before deletion is observed.
- Getting a Node assignment is not the same as restoring a disruption allowance.

## Plan for Maintenance Under Load

Start with the traffic the service must handle during maintenance. A PDB of five for six replicas is only a good policy if five ready replicas can meet the service's latency and error targets during that window. Even then, Kubernetes counts every ready replica equally. It does not know that a JVM has cold caches, is compiling hot methods, or is sharing a saturated database with the other replicas.

Also plan for the resources the replacement needs. Draining cordons the Node, so ordinary Pods such as these invoice replacements must fit on other eligible Nodes. Pods that tolerate `node.kubernetes.io/unschedulable:NoSchedule` and Pods assigned directly with `spec.nodeName` are exceptions. You might have idle cores in the cluster but no eligible Node with `750m` of unallocated CPU and `768Mi` of unallocated memory together. If the replacement cannot fit, the budget can stop later evictions, but the first lost replica stays lost until capacity becomes available.

```mermaid
flowchart TD
    D["Drain requests a healthy eviction"] --> A["Budget allowance available?"]
    A -->|"No"| W["Wait or end the drain"]
    A -->|"Yes"| E["Eviction accepted"]
    E --> R["Replacement needs placement and readiness"]
    R -->|"Healthy surplus restored"| N["Next eviction can proceed"]
    R -->|"No healthy surplus"| W
```
1. `Drain requests a healthy eviction` after marking the target worker unschedulable for ordinary new Pods.
2. `Budget allowance available?` checks whether this healthy Pod may be evicted without spending capacity the budget does not allow.
3. If the answer is no, `Wait or end the drain` means the operator should watch for recovery or stop the maintenance attempt rather than bypass the policy.
4. If the answer is yes, `Eviction accepted` means termination can begin. It does not mean a replacement is already healthy.
5. `Replacement needs placement and readiness` covers two separate gates: a Node must fit, then the Java application must pass readiness.
6. If healthy surplus is restored, `Next eviction can proceed` means a later request can use the replenished allowance. Otherwise, `Wait or end the drain` is still the right choice.

A common mistake is making every placement preference hard. Consider this alternative fragment for `spec.template.spec`:

```yaml
topologySpreadConstraints:
  - maxSkew: 1
    minDomains: 3
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: DoNotSchedule # Hard three-domain policy.
    labelSelector:
      matchLabels:
        app: invoice-api
```

With `DoNotSchedule`, a candidate that violates the skew is rejected. `minDomains: 3` adds a second effect: when fewer than three eligible domains exist, Kubernetes uses zero as the global minimum for its skew calculation. Suppose the third zone's Nodes are gone from the cluster and the two remaining eligible zones each already have two matching Pods. Placing another Pod in either would produce a count of three against a minimum of zero. With `maxSkew: 1`, that Pod cannot be placed in either zone. This can be intentional when running without zone diversity is unacceptable. It is the wrong rule if the service needs to restore replica count in the two surviving zones. In that case use the `ScheduleAnyway` constraint from the Deployment and omit `minDomains`.

Another mistake is configuring zero maintenance headroom. This is valid YAML for an alternative budget in `billing`, but it blocks healthy evictions when the Deployment settles at its normal size of six. Do not install it alongside the example budget.

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: invoice-api
  namespace: billing
spec:
  minAvailable: 6 # Six healthy Pods leave no allowance.
  selector:
    matchLabels:
      app: invoice-api
```

For this workload, `minAvailable: 5` is the better choice if five is a firm serving floor and six is the normal size. If the Deployment can change size and the requirement is “allow at most one unavailable relative to the desired replica count,” use `maxUnavailable: 1` instead of `minAvailable`. Do not set both. They agree in the healthy six-replica case, but `minAvailable: 5` leaves no healthy eviction allowance at five replicas, while `maxUnavailable: 1` allows one when all five are healthy.

An already unhealthy Pod can also hold up a drain. Under the default `IfHealthyBudget` policy, a running, unready Pod can be evicted without spending an allowance when the budget reports `currentHealthy >= desiredHealthy` and `desiredHealthy > 0`. Otherwise, the normal allowance check applies. If experience shows that leaving broken running Pods in place prevents repair, consider setting `spec.unhealthyPodEvictionPolicy: AlwaysAllow`. It allows eviction of running Pods that are not ready even when the budget is below its target. It does not allow extra evictions of healthy Pods. First check that your readiness signal really means the unready Pod cannot take useful traffic.

To practice draining, choose a disposable worker and set `NODE` to its actual name. These are the normal eviction path and the command to make the worker schedulable again after maintenance:

```bash
kubectl drain "$NODE" --ignore-daemonsets --timeout=5m
kubectl uncordon "$NODE"
```

`--ignore-daemonsets` lets drain proceed when DaemonSet-managed Pods are present without evicting them. A DaemonSet runs a Pod on each eligible Node, often for infrastructure tasks. The timeout bounds how long the drain command waits, not how long the worker remains unschedulable. If the drain times out, it can leave the worker marked unschedulable and some Pods already evicted. Check both before deciding whether to resume or uncordon. Do not use `--disable-eviction` as a retry strategy: it switches drain to deletion and bypasses the PDB.

**Key points**
- Size the budget against serving capacity at peak load, not against replica count alone.
- Keep spare capacity in the eligible pool, not merely somewhere in the cluster.
- A hard spread rule can turn a zone outage into sustained under-replication.
- A timed-out drain may already have changed the worker and removed Pods.

## What Scheduling, Affinity and Disruption Budgets Are NOT

```mermaid
flowchart TD
    X["A replica must move or disappears"] --> P["New Pod needs a Node"]
    X --> E["Operator requests eviction of a Ready, non-terminating invoice Pod"]
    X --> L["Node failure or direct deletion"]
    P --> S["Scheduler checks placement"]
    E --> B["Eviction API checks the matching budget"]
    L --> U["Budget cannot veto the loss"]
```
1. `A replica must move or disappears` is the symptom. Which operation caused it determines which protection applies.
2. When a `New Pod needs a Node`, the `Scheduler checks placement` for that new Pod. It does not move existing Pods to make a cleaner layout.
3. When an `Operator requests eviction of a Ready, non-terminating invoice Pod`, the `Eviction API checks the matching budget` and can refuse the request. Pending, terminal, and already-deleting Pods bypass PDB admission.
4. For `Node failure or direct deletion`, the `Budget cannot veto the loss`. Loss of healthy Pods can still reduce the allowance for future evictions.

### Not a Rebalancer

Suppose a repaired zone returns empty while all six replicas are healthy in the other two zones. The scheduler does not move an assigned Pod into the empty zone. Rules such as `ScheduleAnyway` influence the next placement, not the current layout. Check actual placement after recovery. If you need to replace Pods to spread them again, plan that movement as maintenance rather than assuming the scheduler will do it.

### Not a Guarantee Against Outages

The PDB does not reserve five Nodes, five Pods' worth of CPU, or five ready Java processes. A power failure can remove four co-located replicas even when the budget says `minAvailable: 5`. Likewise, deleting a Pod directly does not ask the Eviction API whether the deletion is permitted. Use placement to reduce correlated loss and the Eviction API to control planned loss.

### Not a Deployment Rollout Limit

A Deployment rollout replaces Pods under the Deployment's own strategy. The Deployment controller does not submit those removals to the Eviction API for PDB permission. If the rollout lowers the healthy Pod count, that can still leave no budget for a concurrent drain. Set rollout limits under `spec.strategy.rollingUpdate` and coordinate maintenance with releases; the two policies protect different operations.

**Key points**
- Placement rules apply to new assignments, not automatic rebalancing.
- A PDB cannot veto infrastructure failures or direct deletions.
- Deployment rollout limits and eviction budgets are separate controls.

## Putting It All Together

For `invoice-api`, the design says three concrete things: run only in the application pool, prefer different workers and zones, and gate healthy evictions on the PDB's reported allowance for a target of five healthy Pods. The first is a requirement, the second is a ranking decision, and the third is an admission decision. Review them separately when the service or cluster changes.

```mermaid
flowchart LR
    A["Check labels and spare capacity"] --> B["Verify placement and readiness"]
    B --> C["Check eviction allowance"]
    C --> D["Drain one worker"]
    D --> E["Verify service and replacement"]
    E -->|"Capacity restored"| F["Proceed with maintenance"]
    E -->|"Capacity not restored"| G["Stop and diagnose"]
```
1. `Check labels and spare capacity` means verifying that the surviving application workers have the topology labels and resource headroom needed for replacements.
2. `Verify placement and readiness` means checking where the six Pods actually run and confirming they are ready before you take anything away.
3. `Check eviction allowance` means reading the current PDB status. For this example, six healthy replicas should yield one allowed disruption once the controller has reconciled.
4. `Drain one worker` means using the eviction path and keeping the scope small enough to understand the effect.
5. `Verify service and replacement` means checking that the new Pod is assigned and ready, and that request latency and errors remain within target. Readiness alone cannot tell you that customers saw no degradation.
6. If capacity is restored, `Proceed with maintenance` only after the allowance returns and you have verified the result on the service.
7. If capacity is not restored, `Stop and diagnose` means finding the gate that failed: placement, startup, readiness, or actual serving capacity.

Make that last distinction part of the maintenance runbook. A replacement with no Node sends you to scheduling events and worker capacity. A bound replacement that never becomes ready sends you to image, startup, and probe diagnostics. A ready replacement with rising request latency sends you to application and dependency metrics. Changing the PDB fixes none of those problems.

**Key points**
- Review placement requirements, placement preferences, and eviction allowance independently.
- Rehearse maintenance with a worker unavailable, not just on an idle healthy cluster.
- Use placement, readiness, and service metrics to identify the failure before changing policy.
