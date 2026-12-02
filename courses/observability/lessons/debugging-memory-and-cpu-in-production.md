# Debugging Memory and CPU in Production

At 14:07, one `receipt-api` replica starts taking 900 ms to serve a request that usually takes 80 ms. Kubernetes then reports that the container was killed with an `OOMKilled` reason. The replacement starts quickly, but twenty minutes later it slows down too.

You have two tempting explanations: the application has a memory leak, or it needs more CPU. Neither is a diagnosis. The container can run out of memory while the Java heap still has room, and the application can run slowly because its CPU allowance is exhausted even when the node has idle cores.

Start with the affected replica, not the fleet average. Put the container’s memory and CPU counters next to the Java process’s measurements for the same time window. That tells you whether to look for Java objects that stay reachable, memory outside the heap, or work that spends too much time on a CPU.

In this incident, the heap grows after each traffic burst and stays high after garbage collection. A recording shows where the application creates the objects; a heap dump shows why they stay alive. The fix is not a larger heap. It is to stop keeping rendered receipts after their requests finish.

**Production memory and CPU debugging is the practice of matching operating-system limits, JVM behavior, and application code over the same time window to explain a failure and verify a fix.**

## Start at the Container Boundary

The **heap** is where the Java Virtual Machine (JVM) stores Java objects. **Garbage collection**, or GC, reclaims heap space occupied by objects the application can no longer reach. The process also uses memory outside the heap: compiled code, class metadata, thread stacks, and native buffers are examples. A Linux **control group**, or cgroup, accounts for resources used by a group of processes and can enforce limits on that group. Its memory accounting is not a JVM heap measurement.

A container killed for exceeding its memory limit may leave no Java exception or heap dump. An `OutOfMemoryError`, by contrast, is thrown inside the Java process. The JVM can throw it when the heap is exhausted, and JDK library code can throw it when a direct-buffer reservation fails. Read the actual error message if there is one. A failure to allocate heap space and a failure to reserve a direct buffer do not lead to the same investigation. A restart by itself proves neither.

Use the graph to choose what to measure next. It is not a decision tree that returns a root cause.

```mermaid
flowchart TD
    A["Slow or restarted replica"] --> B["Memory pressure"]
    A --> C["CPU pressure"]
    B --> D["Heap floor rises"]
    B --> E["Heap floor stays flat: check heap residency and other charges"]
    C --> F["CPU throttling rises"]
    C --> G["CPU time rises without throttling"]
```
1. **Slow or restarted replica** is your starting point. Record the pod, container, restart count, image, and incident timestamps so you do not mix measurements from different processes.
2. **Memory pressure** means the container’s memory charge is approaching its limit, or termination evidence points to memory exhaustion. Compare that charge with the JVM’s heap measurements.
3. **Heap floor rises** means used heap stays higher after comparable collections. Investigate which objects survive and who keeps them reachable.
4. **Heap floor stays flat** means used heap after comparable collections is not rising. Check for larger temporary heap peaks, changes in heap commitment or residency, and other cgroup charges before concluding there is a native leak.
5. **CPU pressure** means the replica is using more CPU, waiting for CPU, or both. Compare CPU usage with its configured limit and the change in throttling counters.
6. **CPU throttling rises** means the kernel is restricting the group’s CPU use. Check whether the affected intervals also show worse latency or lower throughput.
7. **CPU time rises without throttling** means more work is getting CPU time without evidence that the quota is stopping it. Profile the work and compare CPU time per completed request.

The **heap floor** is shorthand for used heap after a collection that reclaims the region of the heap you are investigating. Compare equivalent collection points and similar traffic. Frequent collections of newly created objects can leave older objects untouched, so a few minima on a dashboard do not establish a leak.

Start with existing evidence. In this example the namespace is `billing` and the application container is `app`. Use the actual pod name, not a deployment selector that might pick a healthy sibling.

```bash
namespace=billing
pod=receipt-api-7c8d9f6f8d-k2p4w

kubectl -n "$namespace" describe pod "$pod"
kubectl -n "$namespace" logs "$pod" -c app --previous --timestamps
kubectl -n "$namespace" get pod "$pod" -o yaml
```

Read the previous termination state, timestamps, and declared limits together. `--previous` asks for the preceding instance of that container in the same pod; it cannot recover the logs of a deleted pod. Save the evidence while it still exists. A termination reason identifies how a container stopped, not which allocation or request caused it.

On a Linux container using cgroup v2, the following reads the counters when `/sys/fs/cgroup` exposes the container’s own group. Verify the mapping with `/proc/self/cgroup` and the container’s mount layout before interpreting the values. A minimal image may not have a shell or `cat`; use your existing container telemetry in that case.

```bash
kubectl -n "$namespace" exec "$pod" -c app -- sh -c '
  cat /proc/self/cgroup
  for name in memory.current memory.max memory.events cpu.max cpu.stat; do
    printf "\n%s\n" "$name"
    cat "/sys/fs/cgroup/$name"
  done
'
```

`memory.current` measures the group’s current memory charge; `memory.max` is its configured maximum, or `max` if there is no limit at that level. `memory.events` includes an `oom_kill` counter. `cpu.max` gives a quota and period in microseconds, or `max` for the quota. In `cpu.stat`, compare changes in `usage_usec`, `nr_periods`, `nr_throttled`, and `throttled_usec` across the same interval. A nonzero historical counter is not evidence of a new incident. Also check whether a parent cgroup imposes a limit.

**Key points**
- A container memory charge, a JVM heap measurement, and a termination reason answer different questions.
- Compare heap floors after equivalent collections, not just the highest points on a graph.
- Interpret CPU throttling as a change over the affected window, not as a cumulative total.

## Make the Allocation and Retention Visible

The `receipt-api` endpoint serves a document already stored under a UUID. A developer adds a map to avoid a storage read when customers download the same receipt again. That helps repeat downloads in a test. In production, most requests use distinct IDs, so the map accumulates documents with little reuse.

**Allocation** creates an object. **Retention** keeps an object reachable after the operation that created or loaded it has finished. A service can allocate heavily without retaining much, or retain a large heap with modest allocation. You need different evidence for those cases.

```mermaid
flowchart LR
    A["Receipt request"] --> B["Shared receipt map"]
    B -- "Hit" --> E["Write response"]
    B -- "Miss" --> C["ReceiptStore"]
    C --> D["Store receipt bytes in shared map"]
    D -- "Return the same bytes" --> E
```
1. **Receipt request** supplies the receipt ID and consults **Shared receipt map**, which is owned by the controller rather than by a single request.
2. On a **Hit**, **Shared receipt map** returns its existing bytes to **Write response** and avoids a storage read.
3. On a **Miss**, **Shared receipt map** calls **ReceiptStore** to load the document.
4. **ReceiptStore** returns the document to **Store receipt bytes in shared map**. The map receives those bytes as a new value and returns the same bytes to **Write response**, so the current request can write its response and later requests can find the value.
5. **Write response** finishes the HTTP exchange but does not remove the entry from **Shared receipt map**.

The example uses `spring-boot-starter-webmvc`. `ReceiptStore` returns the bytes of an existing receipt; its implementation handles storage access and missing documents. The two controllers use different routes for comparison. Register only the intended implementation in a real service.

```java
package com.example.receipts;

import java.util.UUID;

public interface ReceiptStore {
    byte[] readPdf(UUID receiptId);
}
```

```java
package com.example.receipts;

import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class RetainingReceiptController {
    private final ReceiptStore receiptStore;
    private final ConcurrentMap<UUID, byte[]> receipts = new ConcurrentHashMap<>();

    public RetainingReceiptController(ReceiptStore receiptStore) {
        this.receiptStore = receiptStore;
    }

    @GetMapping(value = "/retaining/receipts/{receiptId}",
            produces = MediaType.APPLICATION_PDF_VALUE)
    public byte[] download(@PathVariable("receiptId") UUID receiptId) {
        return receipts.computeIfAbsent(receiptId, receiptStore::readPdf); // No eviction.
    }
}
```

The map is thread-safe, but thread safety does not give it a size limit or an eviction policy. Each successful load for a new ID adds a key and a value to a map that can live as long as the application. If a storage read blocks inside `computeIfAbsent`, that also keeps a map computation in progress. A test that repeatedly downloads one receipt can expose blocking on its first miss, but it cannot show the map growing across distinct IDs.

Remove the shared map first. That gives you a clean comparison: the bytes still need to exist while Spring MVC writes the response, but this controller no longer stores them after the request.

```java
package com.example.receipts;

import java.util.UUID;

import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class RequestScopedReceiptController {
    private final ReceiptStore receiptStore;

    public RequestScopedReceiptController(ReceiptStore receiptStore) {
        this.receiptStore = receiptStore;
    }

    @GetMapping(value = "/receipts/{receiptId}",
            produces = MediaType.APPLICATION_PDF_VALUE)
    public byte[] download(@PathVariable("receiptId") UUID receiptId) {
        return receiptStore.readPdf(receiptId); // Do not retain bytes in the controller.
    }
}
```

The name describes the bytes’ intended lifetime, not the controller’s Spring bean scope. The controller is still a singleton by default. The change trades fewer retained objects for more storage reads on repeat downloads. Measure that cost before adding a cache back. If repeat downloads justify caching, set a budget based on bytes rather than only entry count, because receipt sizes vary. An expiration time alone does not bound a burst of distinct requests.

This fix does not cap memory used by requests in progress. Fifty concurrent downloads can still hold fifty byte arrays, and slow clients can keep them live longer. A **streaming response** lets the application send the body incrementally. To avoid holding a whole document in memory, read and copy bounded chunks from a source that does not buffer the whole document first. Streaming is worth considering if large documents and concurrent downloads still exceed the memory budget, but it also holds storage and network resources for the duration of the transfer. Bound those resources too.

**Key points**
- Thread safety does not bound a map’s memory use.
- Removing shared retention shortens object lifetime without eliminating per-request allocations.
- Prove there is enough reuse to justify a cache, then give it an explicit memory budget.

## Under the Hood

There are two chains to understand. The first starts at the controller line and ends at a reachable byte array. The second starts at the `jcmd` command line and ends at a diagnostic artifact. If you confuse them, you can mistake a stack that allocated a document for a reference that kept it alive.

At startup, Spring creates the singleton controller and invokes its constructor with the `ReceiptStore` bean. The controller’s field initializer creates the `ConcurrentHashMap` object. It does not load receipts. Spring MVC registers the request mapping at startup; at runtime a servlet request thread invokes the mapped method. The map allocates its internal table on demand and stores successful results as entries.

```mermaid
sequenceDiagram
    participant MVC as MVC
    participant Ctrl as Controller
    participant Map as Receipt map
    participant Store as ReceiptStore
    MVC->>Ctrl: Invoke download
    Ctrl->>Map: Compute absent ID
    Map->>Store: Read PDF on miss
    Store-->>Map: Return byte array
    Map-->>Ctrl: Retain and return bytes
    Ctrl-->>MVC: Return response body
    MVC->>MVC: Write response bytes
```
1. **MVC** invokes **Controller** after matching the route and converting the path variable to a UUID. `RequestMappingHandlerAdapter` is the Spring MVC adapter that invokes the mapped handler method.
2. **Controller** calls `ConcurrentHashMap.computeIfAbsent` on **Receipt map**. The sequence shows a miss; a hit returns the existing array without calling **ReceiptStore**.
3. **Receipt map** invokes the mapping function, `ReceiptStore.readPdf`, on the calling thread. It does not move storage I/O to a background worker.
4. **ReceiptStore** returns a `byte[]` to **Receipt map**. The storage implementation decides where the array was allocated and whether it is shared.
5. **Receipt map** stores the value under the ID and returns the same array to **Controller**. The entry is now a path to the array that outlives this call.
6. **Controller** returns that array to **MVC** as the response body. This does not transfer ownership away from the map.
7. **MVC** uses `ByteArrayHttpMessageConverter` to write the bytes to the HTTP response. Finishing the write does not break the reference from **Receipt map** to the array.

A **GC root** is a starting point from which the collector determines reachability, such as a reference held by an active thread stack. Follow references from a live application context and you can reach its singleton controller, the map field, an entry, and its byte array. After the request ends, the temporary references on that request’s stack can disappear. The map reference remains. GC cannot infer that the customer will never download the receipt again.

On the CPU side, request threads are not the only threads doing work. HotSpot, the JVM implementation used here, also runs GC workers and just-in-time compiler threads. The compiler turns frequently executed Java code into machine code. The Linux scheduler runs all of these threads subject to the group’s CPU budget. A rise in process CPU does not tell you which of those threads consumed it; a CPU quota can delay application and JVM work alike.

**Java Flight Recorder** (JFR) records JVM and application events with timestamps. A **sample** is a selected observation, not a record of every method call. Execution samples are taken periodically; allocation samples are triggered by allocations. A hot stack is a stack that appears often in the relevant samples. JFR can also record allocation samples and GC events when the recording settings enable them. An allocation sample with a usable stack trace can point to where the sampled object was created. It does not, on its own, show the object’s current owner.

```mermaid
sequenceDiagram
    participant Op as Operator
    participant Cmd as jcmd
    participant VM as HotSpot
    participant Rec as JFR
    participant File as Recording file on target filesystem
    Op->>Cmd: Start bounded recording
    Cmd->>VM: Attach and send JFR.start
    VM->>Rec: Start recording with selected event settings
    Rec->>Rec: Collect events and samples
    Rec->>File: Write recording when timed recording stops
```
1. **Operator** picks the affected process and a duration long enough to include slow requests. A recording taken only during recovery can reveal symptoms that persist, but it does not directly measure the missed slow interval.
2. **jcmd** uses the JVM’s local attach mechanism to send `JFR.start` to **HotSpot**. It needs access to the target process and a compatible user and runtime environment. An attach-disabled JVM cannot be profiled this way.
3. **HotSpot** starts **JFR** with the selected event settings. The settings choose which events to capture and, for periodic events, how often to observe them.
4. **JFR** collects events and samples while application, GC, and compiler threads continue their work. It buffers event data and writes chunks to disk for a disk-backed recording. It does not trace every invocation of the controller.
5. **JFR** writes the recording to the named destination when the timed recording stops. **Operator** can then read it offline rather than repeatedly querying a struggling JVM.

Read the recording on the incident timeline. Check which events are actually present before interpreting their absence. Use execution samples to find candidate hot Java stacks, allocation samples to find candidate creation sites, and GC events to see whether collection work increases in the bad interval. The same method may show up in more than one view for different reasons. If requests are slow but Java execution samples do not explain the delay, look at throttling and recorded waits instead of declaring the hottest available stack the cause.

A **heap dump** is a snapshot of heap objects and their references. In a dump analyzer, **retained size** estimates how much heap would become unreachable if a particular object were removed, taking other reference paths into account. A class histogram groups objects by their type and can point you toward large populations of `byte[]`. A dump lets you follow those arrays back to the controller’s map and see whether it is the owner that matters. Neither tool tells you which allocations happened during an earlier window.

### See It Yourself

Run these commands on a controlled replica first. They assume a JDK image with `jcmd` and `jfr` available, a Java process running as PID `1` in that container, and a writable `/diag` directory with enough free space. Verify the PID and directory on the actual replica rather than assuming these conditions. The path is on the target JVM’s filesystem.

```bash
jcmd 1 help JFR.start
jcmd 1 JFR.start name=receipt-incident settings=profile \
  duration=60s filename=/diag/receipt-incident.jfr
```

After the recording stops, inspect its event inventory and selected events. You can run these commands on an analysis machine after transferring the artifact through an approved channel.

```bash
jfr summary /diag/receipt-incident.jfr
jfr print --events jdk.ExecutionSample,jdk.ObjectAllocationSample,jdk.GarbageCollection \
  /diag/receipt-incident.jfr
```

Reproduce the service behavior with many distinct receipt IDs, not repeated reads of one ID. If comparable post-GC measurements rise, use the recording to identify candidate allocation sites. Confirm ownership with a heap dump only if the extra evidence is necessary and the replica can absorb the cost.

```bash
jcmd 1 GC.heap_info
jcmd 1 GC.heap_dump /diag/receipt-heap.hprof
```

`GC.heap_info` is a point-in-time check, not a retention proof. `GC.heap_dump` can request a full collection and pause application work; it can also write a large file. Do not use it as a liveness probe or run it across every replica. In the analyzer, inspect paths from large receipt arrays to GC roots and check whether the path passes through `RetainingReceiptController.receipts`.

**Key points**
- Spring builds the controller at startup; request threads populate the map at runtime.
- JFR connects samples and JVM events to a time window; it does not record every allocation or call.
- A heap dump answers who holds a reference, which is a different question from where it was allocated.

## Capture Evidence Without Worsening the Incident

During an incident, first keep enough capacity serving traffic. Taking a replica out of rotation is useful only if the remaining replicas can handle its load. If the suspect is the last healthy instance, prioritize existing telemetry, load reduction, or a rollback over an expensive diagnostic. A representative recording from a replica that still serves some traffic is often more useful than a long recording from one that is completely idle.

```mermaid
flowchart TD
    A["Capture container counters"] --> B["Choose one replica"]
    B --> C["Record a short JFR window"]
    C --> D{"What remains unexplained?"}
    D -- "Retained heap" --> E["Inspect a heap dump"]
    D -- "Memory gap" --> F["Compare native memory"]
    D -- "CPU time or quota" --> G["Compare stacks and throttling"]
```
1. **Capture container counters** preserves resource and termination evidence before a restart resets or hides it.
2. **Choose one replica** keeps the scope of the investigation small. Check that it experienced the symptom and that recording will not put the whole service at risk.
3. **Record a short JFR window** collects the affected workload with a known start and stop time. Start with a bounded recording rather than enabling every event.
4. **What remains unexplained?** asks which observation still lacks a cause after you align the counters and recording.
5. **Inspect a heap dump** when the post-collection floor rises and you need reference paths to prove ownership. Choose a replica with enough spare capacity and disk.
6. **Compare native memory** when group memory rises more than the heap explains. Split the gap into memory HotSpot can account for and charges you must investigate elsewhere.
7. **Compare stacks and throttling** when CPU work or access to CPU is in question. Check whether extra work, quota pressure, or both coincide with the incident.

### Distinguish Heap Growth From Native Growth

**Native Memory Tracking** (NMT) is a HotSpot facility that accounts for categories of JVM native memory. Turn it on at JVM startup if you want to compare native memory during a future incident. Use a controlled rollout: tracking itself has a cost, and it cannot reconstruct an earlier baseline. Pass options explicitly to the runtime rather than putting JVM flags in Spring’s `application.yml`.

```bash
exec java \
  -XX:NativeMemoryTracking=summary \
  '-Xlog:gc*:stdout:time,uptime,level,tags' \
  -jar /app/receipt-api.jar
```

The GC log records collection timing and heap changes. The NMT setting enables category-level accounting. Establish a comparison point after warm-up, when startup-related class loading and compilation have had time to settle. Compare the same process later, under a known workload.

```bash
jcmd 1 VM.native_memory baseline
# Run this during the later incident window on the same JVM.
jcmd 1 VM.native_memory summary.diff scale=MB
```

**Reserved memory** is virtual address space set aside for use. **Committed memory** is space made available for use within that reservation; it is not the same measurement as resident physical pages. **Resident memory** is memory currently backed by physical pages. Do not subtract a committed NMT total from `memory.current` and call the difference a leak. The measurements cover different things, and the cgroup can also charge file cache and memory used by other processes. NMT does not account for every third-party native allocation.

If the difference points to growing thread memory, compare thread counts and the kinds of work those threads do. If the JVM categories stay flat, look next at the cgroup’s `memory.stat` breakdown and any native libraries or separate processes. The next measurement should narrow the gap, not assume that everything outside the heap belongs to one allocator.

### Distinguish CPU Work From CPU Quota

A **CPU quota** is a budget for CPU time in a scheduling period. With a budget of 100,000 microseconds per 100,000-microsecond period, several threads can consume the group’s allowance in parallel. Once the allowance is gone, the group can be throttled until it is replenished. An idle node does not remove that restriction.

Read `cpu.stat` twice over the bad interval, using the same cgroup as in the first section. If you also count completed requests for that replica, divide the change in `usage_usec` by completed requests to estimate CPU microseconds per completion. Compare intervals with similar request mix, concurrency, and proportions of unfinished work. It is a cgroup-level cost signal that includes background work and any other processes charged to the group, not CPU time attributed to an individual request.

When CPU cost per completion rises and execution samples concentrate in PDF processing, inspect that code before raising the quota. When cost per completion is stable but throttling rises during bursts, check whether available capacity matches concurrency. If allocation samples and GC activity rise together, the application may be spending more CPU producing and reclaiming short-lived objects even though its heap floor stays flat. Reducing allocation is a different fix from removing retention.

A higher CPU limit can be valid if the workload needs the capacity and the node has it. A larger heap can be valid if the live objects are necessary and the container has enough headroom for everything else. Neither change substitutes for verifying what the service spends its resources on.

### Protect the Artifacts

A heap dump can contain receipt bytes, credentials, and customer identifiers. A recording can expose application metadata, stack traces, and any payloads your custom events record. Collect only what you need, store artifacts in an access-controlled destination, and apply a deletion deadline. Do not publish incident captures as ordinary build artifacts. Check the diagnostic volume before starting a recording or dump; filling it can create a second incident.

**Key points**
- Start with counters and a bounded recording; reserve disruptive captures for a specific unresolved question.
- Compare NMT snapshots from the same JVM and keep virtual memory, resident memory, and cgroup charges distinct.
- CPU quota pressure and expensive code can coexist; measure both before changing capacity.
- Treat heap dumps and recordings as sensitive production data.

## What Production Memory and CPU Debugging Is NOT

```mermaid
flowchart TD
    A["Suspicious signal"] --> B["Large heap"]
    A --> C["Hot sample"]
    A --> D["Successful restart"]
    B --> E["Check object lifetime"]
    C --> F["Check CPU and quota"]
    D --> G["Check the same workload"]
```
1. **Suspicious signal** is an observation that tells you where to look, not what change to make.
2. **Large heap** leads to **Check object lifetime**: compare post-collection usage and look for the owners of unexpectedly long-lived objects.
3. **Hot sample** leads to **Check CPU and quota**: confirm the work recurs in the affected interval and check whether throttling also limits progress.
4. **Successful restart** leads to **Check the same workload**: let the replacement warm up and see whether the original behavior returns under comparable traffic.

### Not a Heap Size Contest

A heap that fills and drops can be healthy. Objects created to parse requests or encode responses do not need to survive long. The relevant questions are whether useful throughput falls, GC consumes too much time, or memory crosses a limit. At the other extreme, one receipt map can dominate retained heap even if it accounts for little current allocation. Heap occupancy alone cannot distinguish the two.

### Not a Verdict From One Stack

An execution sample is evidence that a thread was observed in a stack. It is not a stopwatch for the method named at the top, and a handful of samples from startup do not represent steady traffic. Compare a healthy window and a slow one. A common stack may be expected work; the issue might be how often it runs, how much input reaches it, or how little CPU time the group is allowed.

### Not Proof That a Restart Fixed It

Restarting replaces the old process and its receipt map. Requests still in flight when the old process exits are interrupted, but a graceful shutdown can let them finish first. That explains why the new process looks better even if the code did not change. Restarting can be the right way to restore service. Keep the mitigation separate from the fix: the fixed replica should handle distinct IDs for long enough to cross the old failure window without reproducing the same growth.

**Key points**
- Large heap usage is not proof of unwanted retention.
- A sampled stack identifies a candidate, not a complete explanation.
- A restart can restore capacity; a matched workload tests whether the underlying problem remains.

## Putting It All Together

For `receipt-api`, start with a narrow claim: the shared receipt map retains arrays after requests finish, and that retention contributes to the container’s memory growth. JFR and GC logs establish when allocation and heap growth occur. A heap dump establishes ownership. The comparison after removing the map establishes whether that ownership mattered at the container boundary.

```mermaid
flowchart LR
    A["Record the baseline"] --> B["Remove receipt retention"]
    B --> C["Run matched traffic"]
    C --> D{"Do memory, service, and storage checks pass?"}
    D -- "Yes" --> E["Roll out with guardrails"]
    D -- "No" --> F["Investigate remaining pressure or regressions"]
```
1. **Record the baseline** captures document size, distinct IDs, concurrency, completed requests, and the interval in which the old replica fails. Include heap measurements, memory charges, GC activity, and CPU throttling.
2. **Remove receipt retention** replaces the shared map with a storage read per request. Keep resource limits and other application changes fixed so the comparison tests the map.
3. **Run matched traffic** means preserving the request mix and letting the new replica warm up before measuring. Run beyond the old failure window and check storage traffic as well as application behavior.
4. **Do memory, service, and storage checks pass?** asks whether the old heap growth and failure disappear, the container has memory headroom, and comparable work is served with acceptable latency, throughput, and storage load. A lower heap floor with fewer completed requests is not a fair win.
5. **Roll out with guardrails** when those checks pass. Expand gradually and keep watching the same counters.
6. **Investigate remaining pressure or regressions** when a check fails. Separate memory held by in-flight responses, memory outside the heap, CPU work, and throttling, and check whether the extra reads strain storage. Change one factor at a time.

The strongest result is not merely that a replacement stays up. It is that comparable post-collection measurements stop tracking the number of distinct receipts, container memory keeps enough headroom during bursts, and the extra storage reads do not overload the backing store. If memory improves but latency does not, keep the memory fix and open a separate CPU or wait-time investigation. Fixing one cause does not require pretending it explained every symptom.

**Key points**
- Match workload, warm-up, resource limits, and time windows before comparing revisions.
- Verify both the resource improvement and the cost shifted elsewhere.
- Close the investigation with a causal explanation you can test, not just a graph that looks better.
