# Requests, Limits and JVM Sizing

The `invoice-api` team gives each replica of its Java service a `512Mi` memory limit and sets the Java heap maximum to `512m`. The heap is where Java objects live. Both numbers mean 512 mebibytes, so the team expects the process to fit.

At peak traffic, a replica disappears while its heap graph is still below 512 MiB. Kubernetes restarts the container. There is no Java exception in the logs: the Linux kernel killed the process before Java could report one. The heap graph showed only part of what the container was using.

The team raises the memory limit, but slow responses remain. A separate CPU limit of `500m` allows half a CPU's worth of time on average. Several request threads spend that allowance early in a scheduling period, then wait for more CPU time even though the node has idle cores.

The team separates three decisions. It tells Kubernetes how much capacity to plan for, sets the runtime boundaries it actually wants, and gives the JVM a heap budget that leaves room for everything else. It tests those choices together rather than tuning one graph at a time.

**A request is the amount Kubernetes plans for when placing a workload, a limit is a runtime boundary, and JVM sizing is the choice of how much of that boundary the Java process can spend on its heap and other work.**

## What Kubernetes Plans For

On a Linux Kubernetes node, the scheduler compares a Pod's resource requests with the node's *allocatable* capacity: the capacity Kubernetes makes available to Pods after accounting for system needs. A Pod is the unit the scheduler places. In our example, each Pod runs one Java container, so that container's requests are the numbers to consider. For resources requested at container level, add the requests of the ordinary application containers, including any injected proxy. If the Pod specifies a Pod-level CPU or memory request, the scheduler uses that value instead of the container-derived request for that resource. Any Pod overhead is added separately.

CPU and memory use different units. A CPU request of `750m` means 750 millicores, or 0.75 CPU. It is not a claim on a particular core. A memory request of `768Mi` means 768 mebibytes, with one mebibyte equal to 1,048,576 bytes. The `m` suffix is useful for CPU but almost always a mistake for memory: `400m` as a memory quantity means 0.4 bytes, not 400 MiB.

Suppose a node has `1000m` of CPU and `1280Mi` of memory left after accounting for existing requests. A new replica requesting `750m` and `768Mi` fits, even if its memory limit is `1Gi` and its CPU limit is `1500m`. The scheduler does not set aside the difference between the requests and limits. A second identical replica does not fit on that node: only `250m` and `512Mi` of unallocated requested capacity remain.

```mermaid
flowchart TD
    A["Replica requests"] --> B["Check resource fit and other placement requirements"]
    B -->|Suitable node selected| C["Assigned to a node"]
    B -->|No suitable node| D["Pending placement"]
    C --> E["Runtime resource controls"]
```
1. **Replica requests** describe the CPU and memory the scheduler must be able to account for.
2. To **Check resource fit and other placement requirements**, the scheduler compares requests with each candidate node's remaining allocatable capacity and evaluates other constraints.
3. On the **Suitable node selected** branch, the Pod is **Assigned to a node** that passed both checks.
4. On the **No suitable node** branch, the Pod stays in **Pending placement**. Free memory measured at that moment does not make an oversized request fit.
5. After the Pod is **Assigned to a node**, the node applies **Runtime resource controls** when starting the container. This is where requests and limits take on different jobs.

At runtime, a CPU request influences the container's relative share of CPU time when runnable workloads compete. A CPU limit instead puts a ceiling on the time the container can use, even when nobody else wants it. A memory request is not a preallocated private block of RAM. A container can use more than its memory request, but the node needs that memory to be available. During node-wide memory pressure, using more than the request can make a Pod more vulnerable to eviction, which is the kubelet's removal of a Pod to relieve pressure.

Check what was actually admitted, not only what you committed to Git. *Admission* is the API server's step for validating and possibly modifying a submitted object before accepting it. When an incoming Pod specifies a container limit but omits the matching request, Pod API defaulting copies the limit into the request before `LimitRange` admission. A namespace `LimitRange` can supply defaults for fields that are still missing, but it does not overwrite that request. That can turn an intended safety ceiling into a much larger placement requirement.

**Key points**
- The scheduler fits requests against allocatable capacity, not live usage.
- CPU requests influence shares under contention; CPU limits cap time.
- Memory above the request is possible, but it was not accounted for during placement.

## Give the Heap a Budget

Start with a runnable service you can put under load. This Spring Boot application uses `spring-boot-starter-webmvc`. Its endpoint creates an invoice response of a bounded size. A list remains reachable while Spring MVC writes the response; concurrent requests can therefore keep several lists alive at once. The endpoint does not try to simulate a leak or manufacture a particular benchmark result.

```java
package com.example.invoice;

import java.util.List;
import java.util.stream.IntStream;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@SpringBootApplication
public class InvoiceApplication {

    public static void main(String[] args) {
        SpringApplication.run(InvoiceApplication.class, args);
    }
}

@RestController
class InvoiceController {

    @GetMapping("/invoices/preview")
    List<InvoiceLine> preview(@RequestParam(name = "lines", defaultValue = "100") int lines) {
        if (lines < 1 || lines > 10_000) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "lines must be 1 to 10000");
        }
        return IntStream.rangeClosed(1, lines)
                .mapToObj(number -> new InvoiceLine(number, "Invoice line " + number, 1_250))
                .toList();
    }
}

record InvoiceLine(int number, String description, int amountInCents) {
}
```

The wrong configuration gives the heap the whole container allowance. This fragment can start successfully. `-Xmx` sets a maximum; it does not make the full heap resident at launch. The failure can arrive later, as the heap grows and other parts of the process need memory at the same time.

```yaml
resources:
  limits:
    memory: "512Mi"
env:
  - name: JAVA_TOOL_OPTIONS
    value: "-Xmx512m" # Wrong: the heap maximum equals the container limit.
```

The right starting point is to account for memory the heap graph does not show. *Native memory* is memory used outside the Java heap. Examples include class metadata in *metaspace*, machine code in the JVM's *code cache*, and memory for platform thread stacks. A *platform thread* is a Java thread backed by an operating system thread. Direct byte buffers can store their bytes outside the heap, and native libraries can allocate memory too. The container's accounting can also include charged file cache, which is memory Linux uses to keep file contents readily available.

```mermaid
flowchart TD
    A["1 GiB container budget"] --> B["512 MiB heap ceiling"]
    A --> C["Other memory charges"]
    A --> D["Safety margin"]
    C --> E["JVM and native allocations"]
    C --> F["Charged file cache"]
```
1. The **1 GiB container budget** is the runtime boundary for all memory charged to this container.
2. The **512 MiB heap ceiling** is the most heap capacity HotSpot is allowed to grow to in this example. HotSpot is the JVM implementation used here.
3. **Other memory charges** must fit alongside the heap, not inside its ceiling.
4. The **Safety margin** is the portion you leave uncommitted in your sizing calculation for spikes and variation. Nothing enforces it as a separate limit.
5. **JVM and native allocations** include stacks, class metadata, compiled code, and buffers outside the heap.
6. **Charged file cache** is another reason a container's memory reading need not equal a Java process metric.

Here is an illustrative budget, not a universal ratio. If a representative test shows you need to allow 300 MiB for charges other than the heap, plan for `512 + 300 = 812` MiB. Against a `1Gi` limit, that leaves 212 MiB of margin. Measure the charges under load and round up; do not treat the difference between container usage and *heap used* as an exact measurement of native memory. Heap pages can remain charged even when they contain no live objects.

The following Deployment assumes you have built and published the application as a Linux image at the example image reference, with Java 25 and an entry point that runs `java -jar`. Replace the reference with your image before applying the manifest. `JAVA_TOOL_OPTIONS` passes JVM options without making the deployment depend on shell expansion in the entry point.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: invoice-api
spec:
  replicas: 2
  selector:
    matchLabels:
      app: invoice-api
  template:
    metadata:
      labels:
        app: invoice-api
    spec:
      containers:
        - name: invoice-api
          image: registry.example.com/training/invoice-api:1.0.0
          ports:
            - name: http
              containerPort: 8080
          resources:
            requests:
              cpu: "750m"
              memory: "768Mi"
            limits:
              cpu: "1500m"
              memory: "1Gi"
          env:
            - name: JAVA_TOOL_OPTIONS
              value: "-Xms256m -Xmx512m" # Leave room for charges outside the heap.
```

The `768Mi` request is a separate hypothesis about steady demand, not the result of subtracting the heap from the limit. If representative replicas regularly need more than `768Mi`, increase the request or reduce that demand. Otherwise, the scheduler can place more replicas on the same node than can run together comfortably. `-Xms256m` sets the initial heap size; it does not guarantee that 256 MiB of RAM is resident at startup. Increase it only when measurements show that reducing early heap growth is worth the cost.

An alternative is `-XX:MaxRAMPercentage=50.0` **instead of** `-Xmx512m`. That lets HotSpot derive the maximum heap from the memory it detects, subject to its sizing rules and alignment. It is useful when a deployment template supports several memory tiers, but it couples heap size to the detected runtime boundary. With no effective container memory limit, that boundary can be much larger than the request. A percentage is a convenience, not proof that stacks, buffers, and file cache will fit at every tier.

**Key points**
- Set `-Xmx` against a whole-container budget, not equal to the memory limit.
- Size the memory request for credible steady demand, independently of the heap maximum.
- Use percentage-based sizing only when you control and verify the detected memory boundary.

## Under the Hood

The trace starts at `resources` in the Deployment and ends at two different mechanisms: Linux decides when the process can run or how much memory it can charge, while HotSpot decides how to size the heap and parts of its internal machinery. The walkthrough assumes Linux with *cgroup v2*, the unified Linux interface for accounting for and controlling groups of processes. The kubelet is the Kubernetes agent on each node. It asks a *container runtime*, such as containerd, to create and start containers.

```mermaid
sequenceDiagram
    participant API as API
    participant S as Scheduler
    participant K as Kubelet
    participant R as Runtime
    participant J as JVM
    API->>S: Publish pending Pod
    S->>API: Bind Pod to node
    API->>K: Publish assigned Pod
    K->>R: Create and start container
    R->>R: Configure Linux cgroup
    R->>J: Start Java process
    J->>J: Read limits and size heap
```
1. The **API** publishes the admitted Pod. A Deployment leads to a ReplicaSet, which creates the Pods; the **Scheduler** acts on those Pods, not on the Deployment.
2. The **Scheduler** checks node fit and binds the Pod to a node through the **API**. This records placement; it does not set a kernel CPU quota.
3. The **API** makes the assigned Pod visible to the **Kubelet** on that node.
4. The **Kubelet** asks the **Runtime** to create and start the container, passing the resource settings that the node must enforce.
5. The **Runtime** and its low-level execution components configure the Linux cgroup. Its resource settings and counters are exposed as files; the kernel keeps the process group's accounting.
6. The **Runtime** starts the **JVM** inside that cgroup. Java is subject to the cgroup's controls from the start.
7. The **JVM** reads its environment and startup options, then sizes the heap. That reading does not change the limits. Linux enforces them independently as the application runs.

**Placement is an accounting operation.** In the default scheduler, the `NodeResourcesFit` plugin participates in checking whether the Pod's requested resources fit on a node. For the dimensions in this lesson, the calculation uses CPU and memory quantities from the Pod and the node's existing resource accounting. The scheduler neither asks HotSpot how much heap it needs nor watches live traffic to decide whether the next replica will fit.

**CPU is a time budget shared by the cgroup.** On cgroup v2, `cpu.weight` expresses relative CPU weight under contention, and `cpu.max` expresses a quota and a period in microseconds. Suppose the quota period is 100,000 microseconds, a common configuration. A `1500m` CPU limit then corresponds to 150,000 microseconds of CPU time per period. Three runnable threads on three available logical CPUs could collectively spend that allowance in about 50 milliseconds. If they do, they can be throttled until CPU time is available again. A request thread, a garbage collection worker, and a JVM compiler thread all spend time from the same container budget.

**Memory is charged as the process uses it.** On cgroup v2, `memory.current` reports current charge and `memory.max` sets the hard limit. The kernel attempts to reclaim memory, such as eligible file cache, when a charge would exceed that limit. If memory cannot be reclaimed and the kernel selects the Java process for an out-of-memory kill, it sends `SIGKILL`. No Java code can catch this signal or write a final heap dump in response. In contrast, HotSpot can throw `OutOfMemoryError` when it cannot satisfy an allocation within one of its own memory areas. Either failure can happen without the other.

**HotSpot uses the cgroup as an input, not a target it can guarantee.** On supported Linux configurations, its container support is on by default. With no explicit `-Xmx`, detected memory helps determine the maximum heap. With `-Xmx512m`, the explicit ceiling wins. HotSpot can reserve *virtual address space*, a range of addresses for future use, without using that much physical RAM at once. As the JVM commits heap capacity and touches pages, Linux can charge those pages to the cgroup. A drop in live heap after garbage collection does not imply an equal, immediate drop in charged memory.

**CPU detection is an input to JVM and library sizing too.** `Runtime.getRuntime().availableProcessors()` returns an integer processor count available to the JVM. HotSpot can take container CPU constraints into account, but an integer is not a promise of dedicated cores and cannot express a `1500m` limit exactly. HotSpot uses its processor count in defaults such as garbage collection parallelism. Libraries can use the count to size worker pools. The kernel still throttles the sum of runnable work independently of how many workers they create.

### See It Yourself

With the manifest saved as `deployment.yaml`, apply it and send a request through a temporary local port forward. Run the `curl` command in a second terminal while the port forward is running. This checks the endpoint path; it is not a capacity test.

```bash
kubectl apply -f deployment.yaml
kubectl rollout status deployment/invoice-api
kubectl port-forward deployment/invoice-api 8080:8080
```

```bash
curl --fail --silent --show-error \
  'http://localhost:8080/invoices/preview?lines=100'
```

Pick one replica with `kubectl get pods -l app=invoice-api` and substitute its name for `POD_NAME`. These commands assume the image has `sh` and `cat`, and that the container's cgroup files are visible at `/sys/fs/cgroup`. Appending `-Xlog:os+container=trace` to the application JVM options for a test rollout shows what the actual application JVM detects at startup. The command below starts a **second** JVM to show the same detection path without restarting the service; do it on a quiet test replica, since it spends memory and CPU too.

```bash
kubectl exec POD_NAME -- java -Xlog:os+container=trace -version
kubectl exec POD_NAME -- sh -c '
  cd /sys/fs/cgroup &&
  for metric in cpu.max cpu.weight cpu.stat memory.current memory.max memory.events; do
    printf "\n%s\n" "$metric"
    cat "$metric"
  done
'
```

Read `cpu.stat` before and during a representative load test. An increase in `nr_throttled` counts periods in which the group was throttled; compare that increase with request latency over the same interval. `memory.current` is a snapshot, so it can miss short peaks. In `memory.events`, an increase in `oom_kill` records a kill affecting the observed cgroup hierarchy. Read these counters while the affected container still exists, or collect them continuously. A fresh container's counters cannot reconstruct what happened to its predecessor.

**Key points**
- The scheduler accounts for requests; the node and kernel enforce runtime controls.
- CPU quota is shared time per period, not a private set of cores.
- HotSpot's heap ceiling and Linux's whole-container memory limit are independent.

## Diagnose the Failure Before Changing a Limit

A slow response, a Java allocation failure, and a kernel kill require different fixes. Start with the symptom and collect evidence from the same replica and time window. In a two-replica Deployment, one replica can be throttled or restarting while service-wide averages look fine.

```mermaid
flowchart TD
    A["Degraded replica"] --> B["Check container status and logs"]
    B -->|OOMKilled| C["Inspect memory charges"]
    B -->|Java allocation error in logs| D["Identify the failing memory area"]
    B -->|Still running and slow| E["Compare quota and latency"]
```
1. A **Degraded replica** is an individual Pod whose application container restarts, reports an error, or serves requests slowly.
2. **Check container status and logs** to see whether the container exited and what Kubernetes recorded. Use current logs for a running instance and previous logs if the container restarted.
3. On the **OOMKilled** branch, **Inspect memory charges** and any available node evidence to find out whether the container reached its own limit or was affected by broader memory pressure.
4. On the **Java allocation error in logs** branch, **Identify the failing memory area**. Heap, direct buffers, and native threads do not share the same allocation ceiling.
5. On the **Still running and slow** branch, **Compare quota and latency** over the same interval. If throttling does not explain the slow requests, look elsewhere rather than raising the CPU limit reflexively.

Start with the last termination reason and previous container logs. `OOMKilled` is stronger evidence than exit code `137` alone. Code `137` indicates a process killed by signal 9 under the usual exit-code convention; that signal is not unique to a memory kill. The previous instance may have no final log message at all.

```bash
kubectl describe pod POD_NAME
kubectl logs POD_NAME -c invoice-api --previous
```

If Java reports `OutOfMemoryError: Java heap space` and the container has headroom, examine how much heap remains occupied after garbage collection. An expanding set of reachable objects points to retention, such as an unbounded cache. A spike that tracks concurrent previews points to how many responses are built at once or how large each one can be. Raising `-Xmx` is reasonable only if the live data legitimately needs that space and the whole-container budget still fits.

For a native-memory investigation, use a diagnostic image with the Java 25 JDK and start the application with `-XX:NativeMemoryTracking=summary`. *Native Memory Tracking* is HotSpot's accounting for memory it manages. Enable it at JVM startup for an investigation rather than assuming it is free. The example assumes the Java application is process `1` and `jcmd` runs in the same container as the same user; use the actual Java process ID if your entry point starts another process first.

```bash
kubectl exec POD_NAME -- jcmd 1 VM.native_memory baseline
# Run the representative workload before comparing.
kubectl exec POD_NAME -- jcmd 1 VM.native_memory summary.diff scale=MB
kubectl exec POD_NAME -- jcmd 1 GC.heap_info
```

Compare changes in categories such as threads and code with the change in `memory.current`. The report distinguishes *reserved* address space from *committed* capacity, but committed is not identical to physically resident or charged. It does not account for all third-party native allocations or the container's file cache. Use it to narrow the search, not to reconcile every byte.

For CPU, inspect *tail latency*: response times near the slow end of the distribution, such as the 99th percentile. A minute of average CPU usage can hide bursts that exhaust quota in individual periods. If quota throttling and slow responses rise together, test a higher CPU limit while keeping the request unchanged, or remove the CPU limit in a test namespace that permits it. Check the result with competing workloads on the node. An uncapped container can use otherwise idle CPU, but it can also compete more aggressively with neighbors; a shared cluster may require a ceiling for that reason.

Do not compensate for a tight CPU quota by adding a large pool of platform threads. More runnable threads can drain the same allowance earlier, and more platform stacks add memory demand. Even if switching to virtual threads reduces the need for one platform thread per blocked task, a virtual thread still needs CPU when it runs, and each in-flight response still holds data. Bound work where it enters or where it queues, rather than treating the worker count as free throughput.

**Key points**
- Separate a kernel kill from a Java allocation failure before changing heap size.
- Compare per-container counter changes with tail latency in the same interval.
- Native Memory Tracking helps explain growth but cannot replace cgroup accounting.

## What JVM Sizing Is NOT

The three shortcuts below conflate different kinds of numbers. They often survive a quiet development test because none of the boundaries is exercised at once.

```mermaid
flowchart TD
    A["A sizing claim"] --> B["Request means dedicated capacity"]
    A --> C["Heap equals container usage"]
    A --> D["CPU limit equals thread count"]
    B --> E["Check placement and contention"]
    C --> F["Measure whole-container memory"]
    D --> G["Measure quota and runnable work"]
```
1. **A sizing claim** is any shortcut used to justify a resource value without testing what the value controls.
2. **Request means dedicated capacity** is wrong for this Deployment. **Check placement and contention** to see both what fits and how CPU is shared when the node is busy.
3. **Heap equals container usage** ignores other charges. **Measure whole-container memory** alongside heap so you can distinguish JVM object growth from other growth.
4. **CPU limit equals thread count** confuses time with concurrency. **Measure quota and runnable work** to see whether threads can make progress within the allowance.

### A Request Is Not a Private Reservation

A CPU request of `750m` does not pin the service to a core or prevent another process from running there. It affects placement and relative CPU weight. Kubernetes can be configured to assign exclusive CPUs for certain eligible workloads, but that mechanism is not implied by a CPU request on this Deployment. Do not pay for a bigger request expecting it to eliminate throttling when the unchanged CPU limit is the actual constraint.

### A Heap Ceiling Is Not a Process Ceiling

`-Xmx512m` does not say “stop all allocation at 512 MiB.” It gives the object heap a boundary. For example, `ByteBuffer.allocateDirect` can allocate the byte storage outside the object heap, while its Java wrapper still lives inside it. A direct-buffer limit can constrain that category, but it does not cap all native memory. Likewise, lowering the heap ceiling can free room for native memory while making garbage collection more frequent or causing an earlier heap allocation failure. Test the trade, not just the resulting footprint.

### A CPU Ceiling Is Not a Concurrency Setting

A `1500m` CPU limit can coexist with two runnable threads or two hundred. It tells the kernel how much CPU time they may consume together, not how much work the application should admit. Similarly, `-XX:ActiveProcessorCount=2` can change HotSpot's processor count used for sizing; it cannot create two CPUs or change `cpu.max`. Do not add the flag to make a dashboard number look right. Use it only if you can identify a JVM or library sizing decision that needs overriding and show that the override helps under the same quota.

**Key points**
- Requests are not exclusive resources in this configuration.
- `-Xmx` constrains one memory area, not everything the kernel charges.
- JVM processor count and CPU quota solve different problems.

## Putting It All Together

Size the replica against a workload you can describe: typical response size, peak response size, concurrent requests, and startup behavior. For `invoice-api`, exercise the default 100-line response and a mix that includes 10,000-line responses. Use a load generator outside the application container so the generator does not consume the resource budget you are trying to measure. Keep the offered traffic the same when comparing configurations.

```mermaid
flowchart TD
    A["Representative test load"] --> B["Set requests for steady demand"]
    B --> C["Budget heap and other charges"]
    C --> D["Test startup and peak traffic"]
    D --> E["Check placement, memory and latency"]
    E -->|Evidence points to a constraint| F["Change one setting"]
    F --> D
    E -->|Meets targets| G["Roll out with monitoring"]
```
1. **Representative test load** supplies realistic response sizes, arrival patterns, and concurrent work.
2. **Set requests for steady demand** so replicas can be placed together without counting on unused capacity from neighbors.
3. **Budget heap and other charges** by choosing a heap maximum and allowing measured non-heap demand plus margin within the container limit.
4. **Test startup and peak traffic** to catch both early JVM work and pressure after the process has warmed up.
5. **Check placement, memory and latency** using Pod events, cgroup memory and CPU counters, and response times from the same test window.
6. If **Evidence points to a constraint**, **Change one setting**. For example, vary the CPU limit with the heap and workload held constant, then return to **Test startup and peak traffic** to see what changed.
7. If the deployment **Meets targets**, **Roll out with monitoring** so you catch changes in request mix, resource use, and node contention.

For the example values, verify that two replicas can be placed using requests of `750m` and `768Mi` each. Measure whether `768Mi` still describes steady memory demand after warmup. Check peak container memory against `1Gi` while the `512m` heap handles the largest expected mix of responses. Finally, compare latency against `cpu.stat` under the `1500m` limit, including during startup and while other Pods compete for CPU.

Change the knob that matches the evidence. If placement fails, inspect requests and available node capacity. If the heap has headroom but the kernel kills Java, find the charges outside live objects before increasing the heap. If quota throttling coincides with slow responses, test the CPU boundary or reduce runnable work. Write down the workload and observations that justified the final values; the next person should know when those values need to change.

**Key points**
- Size for concurrent work and startup as well as steady traffic.
- Change one constraint at a time and verify the effect under the same load.
- Record why each request, limit, and JVM option exists.
