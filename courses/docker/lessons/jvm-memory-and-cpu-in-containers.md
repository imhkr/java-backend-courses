# JVM Memory and CPU in Containers

Your report service runs on a laptop, then disappears during startup in a container with a 512 MiB memory limit. You gave the Java Virtual Machine (JVM) a 512 MiB heap, the area where it stores Java objects. That sounded like a fit. But the heap is only part of what the process needs, and the Linux kernel can kill the process before Java prints an exception.

You lower the heap ceiling to 256 MiB. The service starts, and a single report returns quickly. With four reports running together, the slowest requests take longer. The container can use 1.5 CPUs’ worth of execution time, even though Java reports two available processors. Both numbers can be correct.

The fix depends on which budget you hit. More heap won’t help workers that have used up their CPU time. More CPU won’t help a process whose memory charges reach the container limit. Before changing either setting, you need to see what Java sized for and what Linux enforced.

In this lesson, you’ll run one Java 25 service, watch those two layers separately, and change the CPU allowance without changing the application. You’ll also reproduce the unsafe heap configuration in a local container so you know what to look for when a process goes away.

**Container-aware JVM tuning means sizing the heap and JVM-managed parallel work using the resource limits the JVM can see, while leaving room for everything else the operating system accounts for.**

## Budget the Container, Not Just the Heap

Linux uses a *control group*, or *cgroup*, to account for and limit resources used by a group of processes. Docker places the container’s processes in a cgroup. This lesson uses cgroup v2, the version whose memory and CPU controls are exposed as files such as `memory.max` and `cpu.max`. If you use Docker Desktop, the Linux kernel enforcing these limits is inside its virtual machine.

```mermaid
flowchart TD
    Budget["Container memory budget"] --> Heap["Java heap"]
    Budget --> Native["Native process memory"]
    Budget --> Other["Other cgroup charges"]
    Budget --> Spare["Headroom"]
```
1. The **Container memory budget** is the amount you plan to stay within. The arrows show how you budget it, not separate compartments that Linux enforces.
2. The **Java heap** holds objects such as a report’s byte array. `-Xmx` sets its upper size limit; `-Xms` sets its initial size.
3. **Native process memory** is memory the process uses outside the heap. It includes platform-thread stacks, class metadata, generated machine code, garbage collector bookkeeping, and memory allocated for direct I/O buffers.
4. **Other cgroup charges** include charged file cache and kernel memory. The cgroup can also account for other processes in the container, not just Java.
5. **Headroom** is the capacity you leave unused on purpose. It gives the service room for bursts such as more concurrent requests or a period of class loading.

For a 512 MiB container, start with a hypothesis: 256 MiB for the heap, 128 MiB for native process memory, 64 MiB for other charges, and 64 MiB of headroom. Those numbers are a planning example, not typical usage. Only the heap gets an explicit JVM ceiling here. If your workload needs 160 MiB of native memory, Linux won’t stop it at your pencilled-in 128 MiB.

The amount of heap you reserve, the amount you commit for JVM use, and the amount physically resident are different. A reservation sets aside a range of virtual addresses. Committing a range makes it available for the JVM to use, but need not bring every page into physical memory at once. A process’s *resident set size*, or RSS, measures its resident pages. It still isn’t the cgroup’s total charge. Comparing `-Xmx` directly with RSS or adding a JVM memory report to RSS will not give you a reliable container budget.

The CPU distinction is similar. A *CPU quota* gives the whole cgroup a budget of execution time in a repeating period. A processor count is an integer the JVM and some libraries use to size parallel work. A quota equivalent to 1.5 continuously busy CPUs does not dedicate a core and a half to the service. Multiple threads can run at once, consume that budget early, and then wait for it to replenish.

**Key points**
- `-Xmx` caps the Java heap, not the container’s memory use.
- Budget for native allocations, other cgroup charges, and bursts separately.
- A CPU quota limits execution time; a processor count helps size parallel work.

## Run a Java Service With a Real Budget

Use a small HTTP service so you can trace the resource use to two lines of code. The `/report` handler fills a 4 MiB array and hashes it repeatedly. The array gives you a visible heap allocation; hashing it gives the workers CPU work. The `/runtime` handler prints the JVM’s processor count and maximum heap in bytes.

```mermaid
flowchart LR
    Client["Host curl"] --> Port["Loopback port 8080"]
    Port --> Server["ReportServer"]
    Server --> Runtime["Runtime endpoint"]
    Server --> Report["Report endpoint"]
```
1. **Host curl** sends requests from your machine to **Loopback port 8080**. The published port is bound to `127.0.0.1`, so this lab does not expose the service on other host interfaces.
2. **Loopback port 8080** forwards traffic to **ReportServer** on port 8080 in the container.
3. **ReportServer** routes `/runtime` to the **Runtime endpoint**, which reports what this running JVM sees.
4. **ReportServer** routes `/report` to the **Report endpoint**, which allocates and processes the array in the same JVM.

Save this as `src/main/java/com/example/container/ReportServer.java`. The executor runs at most four request tasks at once and queues at most 32 more. Four is a deliberate lab setting, not a suggestion for a service with this quota. The `ArrayBlockingQueue` bounds the queue, and when it is full `AbortPolicy` throws `RejectedExecutionException`; it does not implement a useful HTTP overload response. In a production service, reject excess work at a boundary that can send a deliberate response rather than leaving clients to infer what happened.

```java
package com.example.container;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

public final class ReportServer {
    public static void main(String[] args) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress(8080), 0);
        server.createContext("/runtime", ReportServer::runtime);
        server.createContext("/report", ReportServer::report);
        server.setExecutor(new ThreadPoolExecutor(
                4, 4, 0, TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(32),
                new ThreadPoolExecutor.AbortPolicy()));
        server.start();
    }

    private static void runtime(HttpExchange exchange) throws IOException {
        try {
            Runtime runtime = Runtime.getRuntime();
            send(exchange, "processors=%d%nmaxHeapBytes=%d%n".formatted(
                    runtime.availableProcessors(), runtime.maxMemory()));
        } finally {
            exchange.close();
        }
    }

    private static void report(HttpExchange exchange) throws IOException {
        try {
            byte[] report = new byte[4 * 1024 * 1024];
            Arrays.fill(report, (byte) 17); // Write across the entire array.
            MessageDigest digest = sha256();
            for (int pass = 0; pass < 16; pass++) {
                digest.update(report);
            }
            send(exchange, HexFormat.of().formatHex(digest.digest()) + "\n");
        } finally {
            exchange.close();
        }
    }

    private static MessageDigest sha256() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException("SHA-256 unavailable", exception);
        }
    }

    private static void send(HttpExchange exchange, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
        exchange.sendResponseHeaders(200, bytes.length);
        try (var output = exchange.getResponseBody()) {
            output.write(bytes);
        }
    }
}
```

Keep the JDK in this lab image so you can run `jcmd`, the JDK utility for asking a live JVM for diagnostic information. The exec-form `ENTRYPOINT` starts `java` directly. With no injected init process, Java is process 1 inside the container.

```dockerfile
FROM eclipse-temurin:25-jdk
WORKDIR /app
COPY src/main/java/com/example/container/ReportServer.java .
RUN javac --release 25 --add-modules jdk.httpserver -d classes ReportServer.java
ENTRYPOINT ["java", "--add-modules", "jdk.httpserver", "-cp", "/app/classes", "com.example.container.ReportServer"]
```

Save the baseline as `compose.yaml`. The Docker settings limit the container to 512 MiB of memory and 1.5 CPUs’ worth of time. On a host that supports swap accounting, setting `memswap_limit` equal to `mem_limit` prevents the container from adding swap capacity. The `JAVA_TOOL_OPTIONS` environment variable injects JVM options at startup. This lab enables container and garbage collection logging, plus Native Memory Tracking (NMT), which records memory allocations tracked by HotSpot.

```yaml
services:
  reports:
    build: .
    ports:
      - "127.0.0.1:8080:8080"
    mem_limit: 512m
    memswap_limit: 512m
    cpus: 1.5
    environment:
      # Leave capacity outside the Java heap.
      JAVA_TOOL_OPTIONS: >-
        -Xms128m -Xmx256m
        -XX:NativeMemoryTracking=summary
        -Xlog:os+container=trace,gc=info
```

The wrong way is to treat the container limit as a heap target. Save this as `compose.bad-heap.yaml` for the failure comparison later. `AlwaysPreTouch` makes the JVM touch heap pages as it commits them, rather than waiting for application work to touch them. With initial and maximum heap both set to the container limit, this configuration puts the process at risk before the first request. Don’t use it on a running service.

```yaml
services:
  reports:
    environment:
      # Wrong: touch an initial heap sized to the entire container limit.
      JAVA_TOOL_OPTIONS: "-Xms512m -Xmx512m -XX:+AlwaysPreTouch"
```

**Key points**
- Keep the workload fixed when comparing container settings.
- Set container limits in Compose and heap options in the JVM.
- A heap sized to the container limit leaves nothing for the rest of the process.

## Under the Hood

There are two decision makers. HotSpot, the JVM implementation in the lab image, reads the limits and uses them when sizing its own resources. Linux accounts for actual memory and CPU use. It enforces the cgroup limits whether or not HotSpot detected them correctly.

```mermaid
sequenceDiagram
    participant CL as Compose
    participant EN as Engine
    participant LK as Linux
    participant VM as HotSpot
    participant AP as App
    CL->>EN: Create and start reports
    EN->>LK: Apply cgroup limits
    LK->>VM: Start Java in the cgroup
    VM->>LK: Read memory and CPU limits
    LK-->>VM: Return cgroup values
    Note over LK,VM: Linux accounts for resource use and enforces limits from process startup
    VM->>VM: Size JVM resources and initialize the JVM
    VM->>AP: Call main
    AP->>LK: Touch pages and consume CPU time as workers are scheduled
```
1. **Compose** asks the Docker **Engine** to create and start `reports` with the memory and CPU settings from the service configuration.
2. The **Engine**, through its container runtime, configures the cgroup limits in **Linux**. This happens before the application starts.
3. **Linux** starts Java in that cgroup, so resource use is accounted for from process startup.
4. **HotSpot** asks **Linux** for cgroup information, including the limits it can see from inside the container.
5. **Linux** exposes those values through the cgroup filesystem. They describe limits, not how much capacity the application will have to itself.
6. **HotSpot** sizes its heap and uses the detected processor count as an input to JVM defaults. Explicit flags such as `-Xmx256m` override the corresponding automatic sizing.
7. **HotSpot** calls `main`. The **App** creates its HTTP server and executor; the executor starts its request workers as tasks arrive.
8. The **App** touches memory pages as it handles reports, and its worker threads consume CPU time when **Linux** schedules them.
9. **Linux** charges memory and meters CPU use. It may reclaim memory or kill a process if it can’t satisfy a charge; it can delay runnable threads when the CPU quota is spent.

### Startup: turn limits into sizing inputs

During Linux initialization, HotSpot’s `OSContainer::init` initializes container support. With `UseContainerSupport` enabled, as it is by default on Linux HotSpot, `CgroupSubsystemFactory::create` selects the cgroup implementation. The v2 implementation is `CgroupV2Subsystem`. HotSpot uses process membership and mount information, such as `/proc/self/cgroup` and `/proc/self/mountinfo`, to locate the controls it needs. This is how a JVM inside the container can read relevant limits without knowing anything about `compose.yaml`.

When you omit `-Xmx`, HotSpot uses the memory available to it, taking a detected container limit into account, as an input to its heap sizing rules. In this lab you supplied `-Xmx`, so that automatic calculation doesn’t pick the ceiling. HotSpot reserves virtual address space for the heap and commits the initial heap according to its startup settings. The explicit ceiling does not carve out physical memory exclusively for Java objects.

For CPU, suppose `cpu.max` contains `150000 100000`: a quota of 150,000 microseconds in each 100,000-microsecond period. With at least two CPUs available to the process and no tighter constraint, HotSpot rounds this quota-derived count up to two. It also accounts for which CPUs the process is allowed to run on. `Runtime.availableProcessors()` is the application-facing view of the count. The JVM can use it for defaults such as garbage collection worker sizing, but it cannot change the literal `4` passed to your `ThreadPoolExecutor`.

### Runtime: charge pages and meter workers

When the handler executes `new byte[...]`, the JVM allocates in the Java heap. It can often reuse pages that are already available without asking Linux for memory on that particular allocation. When a newly used page needs physical backing, Linux supplies and charges it. Filling the array touches memory throughout the allocation. The report stops needing the array when the handler finishes, but reclaiming the object for reuse does not mean the JVM immediately returns the backing pages to Linux.

CPU time is counted across the cgroup’s threads, not per request. In an idealized period with the example quota, two workers running continuously for 75 milliseconds each would consume the entire 150-millisecond allowance. If that happens before the period ends, runnable workers can be throttled: Linux temporarily stops scheduling them under that quota. Garbage collection and Java compilation threads draw from the same budget. A request can therefore spend longer on the clock without doing any more work.

### See It Yourself

Start the baseline, ask the application what it sees, then check the running JVM. Run these commands from the directory containing `compose.yaml`:

```bash
docker compose up --build -d
curl -fsS --retry 10 --retry-connrefused http://127.0.0.1:8080/runtime
docker compose logs reports
docker compose exec -T reports jcmd 1 VM.flags
docker compose exec -T reports jcmd 1 GC.heap_info
```

In the logs, look for container detection and the memory and CPU values read during initialization. Compare the heap ceiling in `VM.flags` with `maxHeapBytes` from the endpoint. The latter is Java’s view of the maximum heap available for use; don’t require it to match the flag byte for byte across collectors. `GC.heap_info` shows the heap at the time of inspection, not the cgroup’s current memory charge.

**Key points**
- Docker sets the limits before Java starts; HotSpot reads them during initialization and sizing.
- Heap reservation, committed heap, and pages charged by Linux are different quantities.
- CPU throttling can delay application and JVM threads even when both are ready to run.

## Diagnose the Limit You Actually Hit

Start with the symptom, not a flag. A stopped container and a slow container call for different evidence. For a running service, sample counters before and after the same workload. A lifetime counter often tells you less than the change during the interval when requests got slow.

```mermaid
flowchart TD
    Symptom["Slow or missing responses"] --> State["Check container state"]
    State --> Stopped["Stopped or restarting"]
    State --> Running["Still serving"]
    Stopped --> Kill["Match exit state and memory events"]
    Running --> Sample["Compare CPU and memory samples"]
```
1. **Slow or missing responses** send you to **Check container state**. Use `docker compose ps -a` to distinguish a live container from one that stopped or restarted.
2. If it is **Stopped or restarting**, **Match exit state and memory events** with application logs. You’re looking for evidence that Linux killed the process rather than Java reporting an allocation failure or the application exiting for another reason.
3. If it is **Still serving**, **Compare CPU and memory samples** across the slow interval. Relate the changes to request times and garbage collection logs before choosing what to tune.

### A slow service: look for throttling and memory pressure

On a standard cgroup v2 Docker setup with a private cgroup namespace, the container’s cgroup files are visible at `/sys/fs/cgroup`. If the files are not there, inspect the process’s cgroup membership and mount layout rather than substituting host-wide figures. Take this snapshot before and after your test, using the same running container:

```bash
docker compose exec -T reports sh -c '
  for file in memory.max memory.current memory.events cpu.max cpu.stat; do
    printf "\n%s\n" "$file"
    cat "/sys/fs/cgroup/$file"
  done
'
```

`memory.max` is the cgroup’s memory ceiling. `memory.current` is what is charged now, not the peak and not just the Java process’s heap or RSS. In `memory.events`, `max` counts encounters with the limit, while `oom_kill` counts processes killed by an out-of-memory killer in the cgroup. If the service still responds, a rising `max` counter can matter even with no kills: reclaim work can make allocations slower.

In `cpu.stat`, compare `nr_throttled`, the number of throttled periods, and `throttled_usec`, the accumulated throttling time reported by the kernel. If throttling rises during the same interval as the slow responses, quota is a plausible contributor. Neither counter tells you which individual requests waited. Compare under another quota or with fewer concurrent workers to test the explanation.

Send one untimed warmup request, then send 24 more with up to four in flight. Run this from Bash on the host. The client prints elapsed time per request; the run is a diagnostic exercise, not a capacity benchmark.

```bash
curl -fsS -o /dev/null http://127.0.0.1:8080/report
printf '%s\n' {1..24} |
  xargs -P 4 -I '{}' curl -fsS -o /dev/null \
    -w 'job={} seconds=%{time_total}\n' \
    http://127.0.0.1:8080/report
```

If memory rises while the heap stays steady, take a native memory baseline after warmup and compare it after another load interval:

```bash
docker compose exec -T reports jcmd 1 VM.native_memory baseline
# Run the same workload before taking the diff.
docker compose exec -T reports jcmd 1 VM.native_memory summary.diff scale=MB
```

NMT shows changes in reserved and committed memory by JVM category. Its report includes a Java heap category, so don’t add its total to your heap size. It is neither an RSS report nor an inventory of every native allocation in the process. A flat NMT diff does not rule out growth in native libraries or other cgroup charges. Enable it before JVM startup when you need it, and account for its overhead when comparing runs.

### A stopped service: distinguish two kinds of out-of-memory failure

A Java `OutOfMemoryError` means a JVM-side allocation failed. The message matters: `Java heap space` and failure to create a native thread point to different resources. A cgroup out-of-memory kill is different: Linux can terminate the process without giving Java a chance to log an exception or write a heap dump.

Try the bad heap override only after collecting your baseline. It replaces the running lab container:

```bash
docker compose -f compose.yaml -f compose.bad-heap.yaml up -d --force-recreate reports
docker compose ps -a
docker compose logs reports
docker inspect --format 'oom={{.State.OOMKilled}} exit={{.State.ExitCode}}' \
  "$(docker compose ps -a -q reports)"
```

If the container is still starting, check its state again before interpreting the exit fields. An exit code of `137` commonly means the process received `SIGKILL`; by itself, it does not identify who sent the signal. Use the Engine’s `OOMKilled` state and any collected cgroup events to support the diagnosis. The old cgroup and its counters may disappear when the container stops or is replaced, so retain memory events outside the container in production.

**Key points**
- Take counter deltas over the same interval as the latency change.
- Use JVM diagnostics to explain JVM memory and cgroup counters to explain container charges.
- Exit code `137` alone does not prove an out-of-memory kill.

## What Container-Aware JVM Tuning Is NOT

```mermaid
flowchart LR
    Tuning["JVM tuning choice"] --> Heap["Size the Java heap"]
    Tuning --> CPU["Size processor-based defaults"]
    Tuning --> Limits["Leave enforcement to Linux"]
```
1. A **JVM tuning choice** starts by asking which layer owns the problem. A setting that changes sizing need not change what the operating system allows.
2. **Size the Java heap** with an explicit maximum or a percentage sizing rule. Neither controls everything the process allocates.
3. **Size processor-based defaults** by letting HotSpot detect its count or overriding it deliberately. The count can change how much work runs in parallel, not how much CPU time Linux grants.
4. **Leave enforcement to Linux** for actual memory and CPU limits. Update the container settings when the enforced budget, rather than an internal JVM choice, is the constraint.

### It is not a total-memory cap

If you deploy one image with several container sizes, `-XX:MaxRAMPercentage` can be an alternative to `-Xmx`. This override replaces the `JAVA_TOOL_OPTIONS` value from the baseline rather than appending to it. With `-Xmx` removed, HotSpot can derive its heap ceiling from the memory basis it detects and its sizing rules.

```yaml
services:
  reports:
    environment:
      # Alternative: derive the heap ceiling instead of specifying -Xmx.
      JAVA_TOOL_OPTIONS: >-
        -Xms128m -XX:MaxRAMPercentage=50.0
        -XX:NativeMemoryTracking=summary
        -Xlog:os+container=trace,gc=info
```

A percentage is useful only if the detected memory limit is the one you intend to size against. Without a finite container limit, the basis can be much larger than you expect. Also, a fixed cost such as thread stacks or class metadata does not shrink just because you deploy a smaller container. Check both ends of the supported size range. If you deploy one memory size everywhere, an explicit heap ceiling may be easier to review.

### It is not extra CPU

`-XX:ActiveProcessorCount` overrides the JVM’s processor count. The following is the wrong response to throttling at the baseline quota. It can make processor-based defaults larger while the actual CPU budget stays the same. It will not change this lab’s explicitly configured four HTTP workers.

```yaml
services:
  reports:
    cpus: 1.5
    environment:
      # Wrong: report more processors without granting more CPU time.
      JAVA_TOOL_OPTIONS: >-
        -Xms128m -Xmx256m -XX:ActiveProcessorCount=8
        -XX:NativeMemoryTracking=summary
        -Xlog:os+container=trace,gc=info
```

Keep automatic detection unless you have a specific reason to override it. If jobs are competing too aggressively, start by limiting how many can run at once. That can reduce time spent waiting within a request, at the cost of queueing or rejecting more requests at the entrance. If the service needs more total CPU time to sustain the arrival rate, change the quota and verify it in `cpu.max`.

### It is not a live resize contract

A running JVM may observe a different available processor count after its environment changes. That doesn’t promise a larger heap ceiling or a resize of executors that already exist. This service’s worker pool has explicit bounds, and setting a new environment variable does not rewrite JVM startup flags in a live process.

When you roll out a different container budget, start a new instance and verify its observed settings as well as its behavior under load. If you raise the memory limit for this lab but keep `-Xmx256m`, you gain container headroom without raising the configured heap ceiling. That may be exactly the change you want.

**Key points**
- Percentage sizing changes the heap calculation, not total process memory.
- `ActiveProcessorCount` changes the JVM’s count, not the kernel quota.
- Recheck startup sizing and executor configuration when the container budget changes.

## Putting It All Together

Suppose the 256 MiB heap stays stable, there is memory headroom during the test, and the slow requests coincide with rising CPU throttling. Keep the heap and worker count fixed. Change the actual CPU allowance from 1.5 to 2 CPUs. The JVM may report two processors in both runs, but Linux grants more execution time in the second one. That makes this a useful comparison: the displayed processor count can stay the same while the enforced limit changes.

```mermaid
flowchart LR
    Baseline["Record 1.5 CPU baseline"] --> Change["Set 2 CPU quota"]
    Change --> Replay["Replay identical load"]
    Replay --> Compare["Compare latency and counters"]
    Compare --> Decide["Keep or revert"]
```
1. **Record 1.5 CPU baseline** by warming the service and measuring request times and cgroup counter deltas. If you ran the bad heap demo, restore the baseline first.
2. **Set 2 CPU quota** by recreating the service with a Compose override. Keep the image, heap options, and four application workers the same.
3. **Replay identical load** using the same warmup and request concurrency. Verify `cpu.max` so you know the candidate really got a different budget.
4. **Compare latency and counters** from the two runs. Look at the slow end of the request times as well as the change in throttling. Confirm that memory remains within budget.
5. **Keep or revert** based on whether the larger CPU allocation helps enough to justify the extra capacity. If it doesn’t, investigate queueing, garbage collection, or other waits rather than adding CPU again.

Save this as `compose.more-cpu.yaml`:

```yaml
services:
  reports:
    cpus: 2.0 # Change the enforced quota, not the JVM processor count.
```

Restore the baseline if needed, record a run, and apply the candidate:

```bash
docker compose up -d --force-recreate reports
# Warm up and record the baseline before replacing the container.
docker compose -f compose.yaml -f compose.more-cpu.yaml \
  up -d --force-recreate reports
# Warm up again, then repeat the requests and cgroup snapshots.
```

The lab isolates two budgets, but a production test also needs the workload that makes your service expensive: large reports, overlapping requests, and the dependencies and buffers they hold. If the team can explain why it picked a heap ceiling, show which quota is effective, and distinguish a kernel kill from a JVM allocation failure, it has a starting point for the next incident that is better than guessing which flag to raise.

**Key points**
- Change one resource budget at a time and verify that Linux applied it.
- Compare slow requests and counter deltas under the same load.
- Keep the smallest budget that meets the service’s needs with measured headroom.
