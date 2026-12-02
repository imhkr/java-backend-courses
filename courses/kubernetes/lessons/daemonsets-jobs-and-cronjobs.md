# DaemonSets, Jobs and CronJobs

Your Java shop runs an API and a nightly reconciliation process. Reconciliation compares the shop’s order records with a payment provider’s settlement records. The API needs to keep answering requests. The reconciliation process needs to finish, report whether it succeeded, and stop.

The first version puts the reconciliation timer inside the API. When you scale from one API instance to three, all three wake up at midnight and request the same settlement file. An API rollout now affects the bookkeeping schedule, even though the two jobs have nothing to do with each other.

There’s a different problem on the worker machines. You need one copy of a small Java maintenance agent on each Linux machine you’ve approved for the agent. Setting the replica count to match the number of approved machines doesn’t express that: the count says how many copies to run, not where to put each copy.

You move the timer out of the API. A Kubernetes node is a machine registered with the cluster, and a Pod is the unit Kubernetes places on a node to run one or more containers. You now describe three separate outcomes: keep an agent Pod on each eligible node, run reconciliation once on demand, and create a fresh reconciliation run every night.

**A DaemonSet maintains a Pod on each eligible node, a Job runs Pods until a specified amount of work succeeds or the run fails, and a CronJob creates Jobs on a schedule.**

## Choose the Workload by Its Promise

A Kubernetes controller is a control-plane process that compares what you asked for with what exists and makes changes to bring the two closer together. That comparison is called reconciliation. All three workload types use it, but each controller looks for a different kind of gap.

```mermaid
flowchart TD
    W["Work to run"] --> N["One agent per eligible node"]
    W --> O["One run to completion"]
    W --> T["A fresh run on a schedule"]
    N --> D["DaemonSet"]
    O --> J["Job"]
    T --> C["CronJob"]
    C --> J
```
1. Start at **Work to run** and decide what must remain true when nodes, Pods, or schedules change.
2. If you need **One agent per eligible node**, use a **DaemonSet**. Adding an eligible node should add a copy without anyone editing a replica count.
3. If you need **One run to completion**, use a **Job**. A successful exit should count as progress, not trigger a replacement just to keep the program running.
4. If you need **A fresh run on a schedule**, use a **CronJob**. It creates a **Job** for a scheduled occurrence; the Job still owns the work of getting that run to completion.

Eligibility is a placement decision. A label is a key-value attribute on a Kubernetes object. In this lesson, a node must carry both `kubernetes.io/os=linux` and `ops.example.com/node-agent=enabled` before the DaemonSet targets it. A taint is a node-level restriction that can also keep a Pod off the node unless the Pod has a matching toleration. A node can match your labels and still not be a usable place to run the agent.

A Deployment, by contrast, maintains a desired number of interchangeable Pods. It fits the shop API: if any healthy copy can answer a request, you care about how many copies are available, not whether each approved machine runs one. A DaemonSet fits a node-level collector or maintenance agent whose view of the world depends on where it runs.

For a Job, Kubernetes counts successful Pod completions, not settled orders. If the executable exits with code zero after printing an error, Kubernetes cannot tell that reconciliation failed. If it commits work and then dies before reporting success, Kubernetes may run another attempt. Treat the command’s exit status and the operation’s ability to run twice as part of the design.

**Key points**
- Choose a DaemonSet for node coverage, not for a fixed number of replicas.
- Choose a Job when you can define successful completion.
- A CronJob decides when to create a run; a Job decides how that run finishes.

## Build It for a Java Application

Assume your build publishes two Java 25 images to a registry the cluster can pull from. `registry.example.com/shop/node-agent:1.0.0` contains `/app/node-agent.jar`, a long-running agent that writes diagnostics to standard output. `registry.example.com/shop/settlement-reconciler:1.0.0` contains `/app/settlement-reconciler.jar`, a command-line application that exits zero only after its work is durably complete. Substitute your registry and image names before applying the manifests. The examples assume you have permission to create workloads in your current namespace and to label an approved node.

```mermaid
flowchart LR
    A["Approved Linux node"] --> P["Agent Pod"]
    P --> L["Long-running Java process"]
    R["Run request"] --> J["Reconciliation Job"]
    J --> B["Batch Pod"]
    B --> E["Java exit status"]
```
1. **Approved Linux node** matches both labels in the DaemonSet template. The controller targets that node with an **Agent Pod**.
2. **Agent Pod** runs the **Long-running Java process**. If the process exits, the container is restarted because this workload is supposed to stay running.
3. **Run request** creates a **Reconciliation Job**, whether someone submits it manually or the CronJob creates it.
4. **Reconciliation Job** creates a **Batch Pod**. The Pod runs the reconciliation command and exposes its **Java exit status** to Kubernetes through its container status.

### Keep an Agent on Approved Nodes

Save this as `node-agent.yaml`. The resource request is what the scheduler uses to account for placement; the limit bounds what the container can use. These values are starting points for the example, not sizing advice for your agent.

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: shop-node-agent
spec:
  selector:
    matchLabels:
      app: shop-node-agent
  template:
    metadata:
      labels:
        app: shop-node-agent
    spec:
      nodeSelector:
        kubernetes.io/os: linux
        ops.example.com/node-agent: enabled # Opt in one node at a time.
      containers:
        - name: agent
          image: registry.example.com/shop/node-agent:1.0.0
          command: ["java", "-jar", "/app/node-agent.jar"]
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
            limits:
              cpu: 500m
              memory: 256Mi
```

The selector under `spec.selector` matches Pods to the DaemonSet; it must match the labels under `spec.template.metadata`. The `nodeSelector` under the Pod spec is a different selector: it determines which nodes qualify. The manifest deliberately has no host-mounted filesystem or elevated privileges. Placement gives the agent a location, not permission to inspect the host.

```bash
kubectl get nodes -L kubernetes.io/os,ops.example.com/node-agent
kubectl label node worker-a ops.example.com/node-agent=enabled
kubectl apply -f node-agent.yaml
kubectl get daemonset shop-node-agent
kubectl get pods -l app=shop-node-agent -o wide
```

Replace `worker-a` with an approved Linux node from the first command. In the Pod listing, check the `NODE` column, not just the total count. If you label a second eligible node, the count and placement should change without an edit to `node-agent.yaml`.

### Run One Reconciliation

Save this as `reconcile-manual.yaml`. The final application argument is a business date chosen by the operator. Passing it explicitly lets you rerun a particular date without depending on when the operator runs `kubectl`.

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: reconcile-2026-11-30
spec:
  completions: 1
  parallelism: 1
  backoffLimit: 2
  activeDeadlineSeconds: 1800
  template:
    spec:
      restartPolicy: Never # Failed attempts remain separate Pods.
      containers:
        - name: reconcile
          image: registry.example.com/shop/settlement-reconciler:1.0.0
          command: ["java", "-jar", "/app/settlement-reconciler.jar"]
          args: ["2026-11-30"]
          resources:
            requests:
              cpu: 250m
              memory: 256Mi
            limits:
              cpu: "1"
              memory: 512Mi
```

`completions: 1` asks for one successful Pod. `parallelism: 1` asks the controller to run one Pod at a time during normal operation. `backoffLimit` bounds retries after failures, and `activeDeadlineSeconds` bounds the Job’s active lifetime, not just the time spent inside the Java process. Here the deadline is 30 minutes. With `restartPolicy: Never`, a failed container is not restarted inside the same Pod; the Job controller can create another Pod instead.

```bash
kubectl create -f reconcile-manual.yaml
kubectl get pods -l batch.kubernetes.io/job-name=reconcile-2026-11-30
kubectl describe job reconcile-2026-11-30
```

Creating the same named Job again is not a rerun if the object still exists. Use a new Job name for another attempt and keep the same business date if you intend to process the same input. That distinction matters: the Kubernetes name identifies an execution, while the business date identifies the work.

### Schedule Future Runs

Save this as `reconcile-nightly.yaml`. The executable is the same, but `--previous-utc-day` is an argument implemented by the application, not by Kubernetes. This example assumes the Java command resolves it using UTC and then processes all outstanding records for that date. Don’t copy that date rule into a process that can run late across a date boundary; a safer design for that case is in the production section.

```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: reconcile-nightly
spec:
  schedule: "15 2 * * *"
  timeZone: "Etc/UTC"
  concurrencyPolicy: Forbid # Skip overlap with Jobs from this CronJob.
  startingDeadlineSeconds: 900
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 3
  jobTemplate:
    spec:
      backoffLimit: 2
      activeDeadlineSeconds: 1800
      template:
        spec:
          restartPolicy: Never
          containers:
            - name: reconcile
              image: registry.example.com/shop/settlement-reconciler:1.0.0
              command: ["java", "-jar", "/app/settlement-reconciler.jar"]
              args: ["--previous-utc-day"]
              resources:
                requests:
                  cpu: 250m
                  memory: 256Mi
                limits:
                  cpu: "1"
                  memory: 512Mi
```

The five fields in `15 2 * * *` mean minute 15, hour 2, every day of the month, every month, and every day of the week. The CronJob evaluates the expression in UTC, so the intended time is 02:15 UTC. `startingDeadlineSeconds: 900` allows the controller to attempt late **Job creation** if the occurrence is still within its 15-minute window when checked. It does not guarantee that the Job is persisted or that a Pod starts by 02:30. After the Job exists, placement and image pulls can still delay the command.

```bash
kubectl apply -f reconcile-nightly.yaml
kubectl describe cronjob reconcile-nightly
kubectl create job reconcile-smoke --from=cronjob/reconcile-nightly
```

The last command creates a standalone Job from the current template. Run it only in a test environment or when you intend to process real input. It checks that the template can run; it does not test clock behavior or give the Job the CronJob’s overlap protection.

**Key points**
- The DaemonSet’s Pod selector and its node selector solve different problems.
- A Job needs a command that stops and reports failure with a nonzero exit code.
- The CronJob’s starting deadline limits how late the controller may try to create a Job; the Job’s active deadline triggers termination of an overdue run.

## Under the Hood

The Kubernetes API server stores workload objects. The `spec` records what you asked for, and `status` records what controllers or node components have observed. An owner reference is metadata linking a child object to its owner. It lets controllers recognize their children and lets Kubernetes clean them up when the owner is deleted, depending on the deletion policy.

When you apply a manifest, `kubectl` sends it to the API server. The API server validates the request and persists the accepted object. An accepted request doesn’t mean a container is running. The controller manager, `kube-controller-manager`, runs control loops for DaemonSets, Jobs, and CronJobs. The scheduler, `kube-scheduler`, assigns Pods to nodes. The kubelet, an agent on each node, asks that node’s container runtime to start containers and reports what happens.

```mermaid
sequenceDiagram
    participant API as API
    participant CM as Controllers
    participant S as Scheduler
    participant K as Kubelet
    participant R as Container runtime
    participant J as Java
    API-->>CM: Workload change
    CM->>API: Create due Job
    API-->>CM: Job change
    CM->>API: Create owned Pod
    API-->>S: Unassigned Pod
    S->>API: Bind Pod to node
    API-->>K: Assigned Pod
    K->>R: Request container start
    R->>J: Launch Java process
    J-->>R: Process exits
    K->>R: Query container status
    R-->>K: Return termination status and exit code
    K->>API: Write Pod status
    API-->>CM: Pod status change
    CM->>API: Write Job status
```
1. **API** exposes the stored workload change to **Controllers**. Each interested controller watches the resource types it needs.
2. For a due CronJob, **Controllers** creates a Job through **API**. A manually submitted Job starts at the next step and skips schedule evaluation.
3. **API** exposes the new Job to **Controllers**. The Job controller compares the requested completions and parallelism with the Pods it already owns.
4. **Controllers** creates an owned Pod through **API**. The Pod carries the executable, arguments, resource requirements, and other settings copied from the Job template.
5. **API** exposes the unassigned Pod to **Scheduler**. The scheduler checks which nodes can run it.
6. **Scheduler** binds the Pod to a node through **API**. Binding records placement; it does not start Java.
7. **API** exposes the assigned Pod to the **Kubelet** on that node. Other nodes do not start a copy of the same Pod.
8. **Kubelet** starts **Java** through the container runtime. The runtime starts the image’s process with the command and arguments from the Pod spec.
9. When **Java** exits, **Kubelet** observes the result through the runtime. The exit code is the process’s report of success or failure.
10. **Kubelet** writes the observed container and Pod status to **API**.
11. **API** exposes the Pod status change to **Controllers**. The Job controller counts progress from Pod state, not from the application’s logs.
12. **Controllers** writes Job status through **API**. If the Job still needs a successful completion and can retry, the controller can also create a replacement Pod.

### What Runs Before Any Pod Exists

At controller startup, the control plane sets up list-and-watch clients. A list populates a local cache with objects that already exist; a watch delivers subsequent changes. An informer is the client-side component that maintains that cache and notifies interested code about changes. A controller waits for the caches it needs before relying on them. That is why restarting the controller manager doesn’t mean forgetting the Jobs that already exist.

An event normally puts an object key, often a namespace and name, on a work queue. Controller workers run as goroutines, Go’s units of concurrent execution. A worker reads a key, looks at the cached objects, and sends necessary changes back through the API server. A queue can combine repeated notifications for a key; a failed reconciliation can put the key back for a later attempt. A controller reacts to the state it sees at reconciliation time, not to a guarantee that it processed every intermediate event as a separate instruction.

There’s no Java timer thread in the CronJob controller and no sleeping Pod between runs. The controller can queue a CronJob for a future check and also revisit it when relevant objects change. Java first starts when the chosen node runs the container.

### How the Paths Differ

For the DaemonSet, the controller compares the nodes that should have an agent against the Pods it owns. For a missing copy, it creates a Pod with required node affinity targeting the chosen node. Node affinity is a placement rule that tells the scheduler where a Pod is allowed to go. The scheduler still binds the Pod and can refuse placement if, for example, that node lacks the requested memory. Another node with spare capacity cannot stand in for the target, because it would give you two copies in one place and none in the other.

The DaemonSet loop also accounts for Pods on nodes that no longer qualify. If you remove the opt-in label, the controller can delete the agent Pod on that node. That takes an API update and another reconciliation pass. Label removal is not a synchronous stop command.

For a Job, the controller compares successful, failed, and active Pods with the Job’s specification. A Pod that succeeds counts toward `completions`. A failed Pod can lead to another Pod after a retry delay. Once the Job meets its success criteria, or reaches a failure condition such as its active deadline, the controller records the outcome. The controller and the kubelet operate independently; observing a failure and terminating remaining Pods takes time.

For a CronJob, the controller evaluates the cron expression against the stored scheduling state and the current time. Before creating a Job, it considers whether the schedule is suspended, whether a missed occurrence is still within the starting deadline, and whether the concurrency policy permits a new Job. When it creates one, it copies `jobTemplate.spec` into the new Job and records ownership. Editing the template later affects future Jobs; it does not rewrite the Jobs that already exist.

### See It Yourself

Watch Jobs in one terminal and Pods in another. For a schedule test, use an isolated namespace with nonproduction inputs and temporarily set a copy of the CronJob to `schedule: "*/2 * * * *"`. Apply that copy and wait for a scheduled run rather than using `--from=cronjob`.

```bash
kubectl get jobs --watch
kubectl get pods --watch -o wide
```

Once a scheduled run appears, substitute its Job and Pod names here. The first two queries show the ownership links. The third shows the timestamp the CronJob assigned to that scheduled occurrence, which you can compare to the creation time in `kubectl describe job`. The final query shows the exit code once the `reconcile` container has terminated.

```bash
kubectl get job "$JOB" -o jsonpath='{.metadata.ownerReferences[0].name}{"\n"}'
kubectl get pod "$POD" -o jsonpath='{.metadata.ownerReferences[0].name}{"\n"}'
kubectl get job "$JOB" -o go-template='{{index .metadata.annotations "batch.kubernetes.io/cronjob-scheduled-timestamp"}}{{"\n"}}'
kubectl get pod "$POD" -o jsonpath='{.status.containerStatuses[?(@.name=="reconcile")].state.terminated.exitCode}{"\n"}'
```

**Key points**
- Controllers create and account for Pods; the scheduler binds them; kubelets run their containers.
- The DaemonSet controller chooses target nodes, but the scheduler still checks each placement.
- Job status comes from observed Pod outcomes, not log messages or database state.
- Watch ownership and status to see where progress stopped.

## Design for Retries and Delays

The costly failure is not always a visible failed Job. Suppose the reconciler commits a database change, then the node disappears before the kubelet reports success. Kubernetes has no way to inspect the database transaction. A retry can repeat changes the business already recorded. Design the write to be **idempotent**: running it again for the same input leaves the same durable result.

```mermaid
flowchart TD
    A["Job attempt"] --> D{"Result exists for this input"}
    D -->|No| W["Insert result"]
    D -->|Yes| K["Keep existing result"]
    W --> C["Commit or confirm"]
    K --> C
    C --> S["Report success"]
```
1. **Job attempt** identifies an input using a stable business key, not a Pod name.
2. **Result exists for this input** is the decision enforced by a database uniqueness constraint. The application does not make it with a separate read.
3. On **No**, **Insert result** records the result for that key.
4. On **Yes**, **Keep existing result** avoids duplicating the accounting entry.
5. Both paths reach **Commit or confirm**. The first commits the new result; the second confirms that a result for the input already exists.
6. Only then does **Report success** tell Kubernetes the command is done. If termination happens between commit and exit, the next attempt follows the existing-result path.

### Give the Database the Final Say

Assume a provider’s finalized settlement record is immutable and its reference is unique within a business date. The wrong approach is to read first and decide whether to insert in application code. Two processes can both see no result. Without a uniqueness constraint, both can write a row; with the constraint, one can still fail an otherwise valid retry.

```sql
BEGIN;
SELECT settled_cents
FROM settlement_result
WHERE business_date = DATE '2026-11-30' AND provider_ref = 'SET-4931';
-- A separate insert based on this read races with other writers.
COMMIT;
```

Use the business key as a constraint, and make each insert handle a duplicate in the same statement. Run the `CREATE TABLE` as a migration; run the `INSERT` with the values from the provider record.

```sql
CREATE TABLE settlement_result (
    business_date date NOT NULL,
    provider_ref text NOT NULL,
    settled_cents bigint NOT NULL,
    PRIMARY KEY (business_date, provider_ref)
);

INSERT INTO settlement_result (business_date, provider_ref, settled_cents)
VALUES (DATE '2026-11-30', 'SET-4931', 12900)
ON CONFLICT (business_date, provider_ref) DO NOTHING; -- Safe to repeat.
```

If the same reference can arrive with a different amount, don’t silently discard the difference. Check the stored amount and surface the conflict according to the accounting rules. For effects outside the database, such as calling a payment API, use an idempotency key accepted by that system or a durable record with a recovery process. A unique constraint on your database cannot make a remote API call atomic.

### Bound Work Where It Runs

Schedule deadlines, Job deadlines, and application timeouts protect different resources. A CronJob starting deadline tells the controller to skip an occurrence that is already too old when checked. A Job active deadline tells the Job controller to stop retrying and terminate active Pods once it observes that the deadline has elapsed. A timeout on an individual HTTP or database call frees the resources held by that call and gives Java a chance to report what failed. Don’t make the cluster’s termination path your normal request timeout.

Think through the failure under load. Twenty Jobs created from different CronJobs can hit the same provider and exhaust its rate limit. Retrying all of them can repeat the spike. Bound application retry time and connection use, and choose Job retry and parallelism settings that fit the shared service’s capacity. `parallelism: 1` on each Job does not mean one request across the cluster.

The nightly example’s `--previous-utc-day` is convenient, but it uses the clock at execution time. If the process wakes up on a different UTC date from the one you expected, it may choose the wrong file. For a process that cannot skip a date, record which business dates are still pending and have the scheduled command claim outstanding work durably. Keep explicit date arguments for operator-driven backfills, meaning deliberate runs for older periods. That design also lets a later run recover work after a missed schedule.

### Monitor Coverage and Outcomes

For the agent, watch desired, scheduled, and ready counts, but also alert if no nodes are eligible when you expect some. A DaemonSet that desires zero Pods and has zero ready Pods may be doing exactly what its labels say. When the cluster grows, the agent’s resource demand grows with it. Capacity planning must account for one copy on every eligible node, not just the initial count.

For reconciliation, alert when an expected business date has no successful result. A green Job tells you a command exited successfully, not that every expected date was processed. Retain enough failed Job history for diagnosis and send logs to a store that outlives Pods. A Job history limit counts objects; it is not a time-based logging policy.

**Key points**
- Make externally visible writes safe to repeat before enabling automatic retries.
- Set application timeouts, Job deadlines, and CronJob starting deadlines for different failure modes.
- Use durable business dates and results to detect skipped work.
- For a DaemonSet, zero desired Pods can indicate a placement configuration error.

## What These Workloads Are NOT

```mermaid
flowchart TD
    W["Workload guarantee"] --> D["Node placement"]
    W --> J["Run completion"]
    W --> C["Scheduled creation"]
    D --> H["Not host access"]
    J --> X["Not exactly-once effects"]
    C --> T["Not a real-time clock"]
```
1. **Workload guarantee** means the outcome the Kubernetes controller tries to maintain or achieve.
2. **Node placement** is the DaemonSet’s concern. **Not host access** marks the boundary: a Pod on a node does not automatically gain permission to use host resources.
3. **Run completion** is the Job’s concern. **Not exactly-once effects** marks the boundary: a successful completion count cannot tell whether a database or external system saw the same operation twice.
4. **Scheduled creation** is the CronJob’s concern. **Not a real-time clock** marks the boundary: scheduling an occurrence doesn’t guarantee that a Job is created, or that Java starts, at that exact moment.

### A DaemonSet Is Not Host Access

Putting a Pod on each node doesn’t expose the node filesystem, processes, or network interfaces to the container. Start without special privileges. If your agent genuinely needs a host directory, give it only that directory and prefer read-only access. Review the effect independently of placement: a misplaced agent is a coverage problem, but a compromised agent with broad host access can affect the machine it runs on.

### A Job Is Not an Exactly-Once Executor

The tempting configuration is to disable retries and declare that duplicates are impossible:

```yaml
spec:
  completions: 1
  parallelism: 1
  backoffLimit: 0 # Stops retries after failure; not an execution lock.
```

This Job spec fragment changes failure handling. It doesn’t create a lock on the business operation. Another operator can launch another Job, and in some failure cases Kubernetes can start the same program more than once even for a single-completion Job. Use the business key and atomic write from the previous section. Then choose `backoffLimit` based on how useful a retry is, not as a substitute for that write.

### A CronJob Is Not a Real-Time Clock

`Forbid` is scoped to Jobs created by the same CronJob. It does not serialize a manual Job, a second CronJob, or a process outside the cluster. `Replace` directs the controller to replace an active scheduled Job with the new one; it is not a guarantee that the old process has finished shutting down before the new one starts. Use the template’s `Forbid` policy to avoid ordinary overlap, and let the application or database enforce any business constraint that must hold across every caller.

**Key points**
- Node placement and host permissions are separate decisions.
- Kubernetes records successful completions, not an exactly-once guarantee for side effects.
- CronJob concurrency policy is local to one CronJob and is not a distributed lock.

## Putting It All Together

The shop keeps its API in a Deployment, its diagnostics agent in a DaemonSet, and its accounting command in a Job template used by a CronJob. It can also run that command in a standalone Job for a specific business date. There are two ways to launch the command, but only one set of rules for recording an accounting result.

```mermaid
flowchart LR
    L["Approved node labels"] --> A["DaemonSet agent"]
    O["Operator date"] --> M["Manual Job"]
    S["UTC schedule"] --> N["Nightly Job"]
    M --> R["Java reconciler"]
    N --> R
    R --> B["Durable business result"]
```
1. **Approved node labels** tell the **DaemonSet agent** where to run. Adding or removing an opt-in label changes placement without changing application code.
2. **Operator date** gives the **Manual Job** a fixed input to rerun. The date is independent of the Job’s object name.
3. **UTC schedule** tells the CronJob when to create a **Nightly Job**. It does not tell the database whether a date is already complete.
4. Both **Manual Job** and **Nightly Job** start the same **Java reconciler**, so operator runs and scheduled runs use the same write rules.
5. **Java reconciler** records a **Durable business result** before exiting successfully. You can check that result even after Kubernetes deletes the Job and its Pods.

Verify one outcome at a time. First enable the agent on one test node and confirm where its Pod runs. Next run one reconciliation date twice under different Job names and confirm that the database still records one result per provider reference. Finally watch a real CronJob occurrence and compare its scheduled timestamp, Job creation, Pod start, and business result. Those are separate checkpoints; watching them in order tells you whether to investigate scheduling, placement, execution, or the application’s write.

If the nightly run is missing, check the CronJob before searching application logs: it may never have created a Job. If you have a Job but no running Pod, inspect the Job and Pod events before changing the Java code. If the Pod exits successfully but the settlement is missing, inspect the command’s success criteria. Kubernetes can only act on the result your process reports.

**Key points**
- Verify agent placement, Job completion, and scheduled creation separately.
- Reuse the same business write rules for manual and scheduled runs.
- Measure success where it matters: one durable result for each expected business input.
