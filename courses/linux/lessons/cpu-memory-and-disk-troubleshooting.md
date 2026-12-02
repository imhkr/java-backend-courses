# CPU, Memory and Disk Troubleshooting

You deploy a Java checkout service and its price endpoint starts missing deadlines. Saving a receipt involves a disk write, but calculating a price does not. Both endpoints run in the same process, so you start by asking what they share rather than assuming they have the same problem.

The host dashboard shows idle CPU time, little completely unused memory, and regular disk activity. None of those readings tells you why a price request took longer. A machine can have idle CPUs while a service is prevented from using them. It can also use spare memory to cache files without putting applications under pressure.

You compare slow requests with counters from the service’s Linux control group, or *cgroup*: a set of processes whose resource use the kernel accounts for and can limit together. The group repeatedly spends its CPU allowance before the next refill. The JVM still has work to do, but its workers have to wait.

You restore the previous CPU allowance and repeat the same workload. The price endpoint recovers without a heap change or a storage change. The evidence that matters is not that the host looked busy or idle. It is that changing one limit removed the wait you had identified.

**CPU, memory and disk troubleshooting traces a slow or failed operation to the resource it waited for and the boundary at which that resource was limited.**

## Start With the Slow Request

Start with one operation, one affected instance, and one time window. “Checkout is slow” is too broad. “Price requests on this instance miss their deadline during the sale” gives you a request path to inspect and a window in which to compare measurements. Record completed requests and errors as well as latency: a service that times out more requests can look faster if the dashboard counts only successful responses.

There are three different questions to ask. For CPU, was a worker executing, or was it ready to execute but not getting a turn? For memory, was the JVM pausing to collect objects, or was Linux making tasks wait while it recovered memory? For disk, did an operation fail because the filesystem could not allocate something, or did it succeed slowly because it had to wait for I/O?

```mermaid
flowchart LR
    A["Slow price request"] --> B["Request time window"]
    B --> C["Java process"]
    C --> D["Service cgroup"]
    C --> E["Receipt path"]
    E --> F["Backing mount"]
```

1. Start with the **Slow price request** and pin down its **Request time window**, so you can compare events that actually overlapped.
2. Use the **Request time window** to identify the affected **Java process**. A healthy replica can hide an unhealthy one in a fleet average.
3. Map the **Java process** to its **Service cgroup**. The group can have tighter limits than the host and can include more processes than Java alone.
4. Identify the **Receipt path** used by the **Java process**. Even if the price path does not write receipts, the two handlers can compete for the same worker threads.
5. Resolve the **Receipt path** to its **Backing mount**, the filesystem mounted at that location. Free space or device activity for a different mount does not answer a question about receipt writes.

A *counter* accumulates events. If a group has been throttled thousands of times since startup, that fact says little about a request that ran this afternoon. Take two readings and subtract the earlier one from the later one. Keep both readings tied to the same process and cgroup: a restart can replace either and reset the counters you are comparing.

A *snapshot* describes a state at the moment you read it. A thread dump is a snapshot; it might catch a worker during a short wait, or miss that wait entirely. Use snapshots to identify what to investigate and interval measurements to tell whether the condition persists. Neither by itself establishes why a particular request was late.

**Key points**
- Start with the affected operation, instance, and time window.
- Measure at the scope that owns the limit: thread, process, cgroup, mount, or device.
- Compare counter changes during the incident, not totals since startup.

## Build a Small Checkout Lab

The lab keeps the two request paths separate so you can see where they meet. The price handler feeds the same byte array into a single SHA-256 digest 1,024 times per request to make CPU work easy to find. The receipt handler writes a small temporary file and asks the operating system to make the file update durable. Four named worker threads serve both paths.

```mermaid
flowchart LR
    A["Local client"] --> B["HttpServer"]
    B --> C["Checkout workers"]
    C --> D["Price digest"]
    C --> E["Receipt file sync"]
```

1. The **Local client** connects to **HttpServer** on the loopback address, which keeps the lab off the network.
2. **HttpServer** submits request work to the **Checkout workers** instead of doing the handler’s computation or file work on the dispatch thread.
3. A worker handling `/price` runs **Price digest**, which reads a byte array and computes a digest without opening a receipt file.
4. A worker handling `/receipt` runs **Receipt file sync**, which waits for the file update before replying. While it waits, that worker cannot take a price request.

Save the following as `CheckoutLab.java`. The receipt directory comes from the constructor, so you can choose the filesystem you want to observe. The nested event measures the file sync call with Java Flight Recorder (JFR), the JDK’s event recording facility.

```java
package com.example.debugging;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.Random;
import java.util.concurrent.Executors;
import jdk.jfr.Event;
import jdk.jfr.Label;
import jdk.jfr.Name;

public final class CheckoutLab {
    private static final byte[] PAYLOAD = createPayload();
    private final Path receiptDirectory;

    public CheckoutLab(Path receiptDirectory) {
        this.receiptDirectory = receiptDirectory;
    }

    public static void main(String[] args) throws IOException {
        CheckoutLab lab = new CheckoutLab(Path.of(args[0]));
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 8080), 0);
        server.setExecutor(Executors.newFixedThreadPool(
                4, Thread.ofPlatform().name("checkout-", 0).factory()));
        server.createContext("/price", lab::price);
        server.createContext("/receipt", lab::receipt);
        server.start();
    }

    private void price(HttpExchange exchange) throws IOException {
        try (exchange) {
            MessageDigest digest = sha256();
            for (int iteration = 0; iteration < 1_024; iteration++) {
                digest.update(PAYLOAD);
            }
            reply(exchange, HexFormat.of().formatHex(digest.digest()) + "\n");
        }
    }

    private void receipt(HttpExchange exchange) throws IOException {
        try (exchange) {
            Path receipt = Files.createTempFile(receiptDirectory, "receipt-", ".bin");
            try (FileChannel channel = FileChannel.open(receipt, StandardOpenOption.WRITE)) {
                ByteBuffer buffer = ByteBuffer.wrap(PAYLOAD);
                while (buffer.hasRemaining()) {
                    channel.write(buffer);
                }
                ReceiptSync sync = new ReceiptSync();
                sync.begin();
                try {
                    channel.force(true); // Wait for file content and metadata to be forced.
                } finally {
                    sync.end();
                    sync.commit();
                }
            } finally {
                Files.deleteIfExists(receipt);
            }
            reply(exchange, "receipt sync complete\n");
        }
    }

    private static void reply(HttpExchange exchange, String text) throws IOException {
        byte[] body = text.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "text/plain; charset=UTF-8");
        exchange.sendResponseHeaders(200, body.length);
        exchange.getResponseBody().write(body);
    }

    private static MessageDigest sha256() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException("SHA-256 is unavailable", exception);
        }
    }

    private static byte[] createPayload() {
        byte[] bytes = new byte[64 * 1024];
        new Random(42).nextBytes(bytes);
        return bytes;
    }

    @Name("com.example.debugging.ReceiptSync")
    @Label("Receipt file sync")
    static final class ReceiptSync extends Event {}
}
```

Run the lab on a Linux development machine with systemd, cgroup v2, and `JAVA_HOME` set to a Java 25 JDK. Use a directory on a local disk-backed filesystem rather than an in-memory filesystem. The transient systemd service runs Java as your user, but gives it a separate cgroup. `CPUQuota=50%` grants half of one logical CPU’s runtime, not half of the whole host. `MemoryMax` caps the group’s memory; `-Xmx` sets a separate maximum for the Java heap, where Java objects live.

```bash
mkdir -p "$PWD/out" "$PWD/receipts"
"$JAVA_HOME/bin/javac" --add-modules jdk.httpserver -d "$PWD/out" CheckoutLab.java

sudo systemd-run --unit=checkout-lab.service \
  --property=Type=exec --property="User=$(id -un)" \
  --property=CPUQuota=50% --property=CPUQuotaPeriodSec=100ms \
  --property=MemoryMax=512M \
  "$JAVA_HOME/bin/java" --add-modules jdk.httpserver \
  -Xmx128m -XX:NativeMemoryTracking=summary \
  -cp "$PWD/out" com.example.debugging.CheckoutLab "$PWD/receipts"
```

Once the listener is ready, make a request to each endpoint. `Type=exec` confirms that systemd could execute Java, not that the application is ready to answer HTTP. Use `MainPID` to get the process ID rather than choosing the first Java process on the host.

```bash
curl -fsS --max-time 5 http://127.0.0.1:8080/price
curl -fsS --max-time 5 -X POST http://127.0.0.1:8080/receipt

pid=$(systemctl show --property=MainPID --value checkout-lab.service)
ps -p "$pid" -o pid,comm,args
cg_rel=$(sed -n 's/^0:://p' "/proc/$pid/cgroup")
cg="/sys/fs/cgroup${cg_rel%/}"
receipts="$PWD/receipts"
findmnt -n -o FSTYPE -T /sys/fs/cgroup
```

These commands assume the host’s cgroup view, with the unified `cgroup2` filesystem mounted at `/sys/fs/cgroup`. Stop and verify the mapping if `MainPID` is `0`, the `0::` line is missing, or the resulting directory does not exist. A container can have a different view of process IDs, paths, and cgroups; do not combine a container-relative path with an unrelated host mount.

**Key points**
- Separate CPU work from file work so you can test each path.
- A fixed worker count does not imply a bounded request queue; this server is a lab, not a production template.
- A JVM heap limit and a service memory limit govern different things.

## Under the Hood

At startup, `HttpServer.create` binds a local socket. `createContext` registers the handlers, and `start` begins serving requests. `Executors.newFixedThreadPool` supplies an executor with a shared work queue, starting workers as tasks arrive up to the configured count. Those workers are Java platform threads, which HotSpot on Linux runs on operating-system threads. Linux schedules those threads; the executor does not hand out CPU time.

The receipt path shows how one request can encounter more than one kind of wait. This is one possible order for a buffered write on a local filesystem. A real request can be throttled later in the sequence, and some writeback can happen before the explicit sync.

```mermaid
sequenceDiagram
    participant C as Client
    participant H as HttpServer
    participant E as Executor
    participant W as Worker
    participant S as Scheduler
    participant F as Filesystem
    participant D as Block device
    H->>E: Submit exchange task
    S->>W: Schedule worker
    W->>E: Take queued exchange task
    W->>W: Parse request and invoke receipt handler
    opt CPU allowance spent
        S-->>W: Throttle group work
        S->>W: Make worker eligible again
    end
    W->>F: Write receipt bytes
    F-->>W: Accept bytes into cache
    W->>F: Request file sync
    F->>D: Submit writes and flushes
    D-->>F: Report completion
    F-->>W: Return from sync
    W->>F: Close channel and delete temporary file
    W-->>C: Send HTTP 200 headers and response body
    W->>W: Close HTTP exchange
```

1. **HttpServer** submits the receipt task to the executor. The **Worker** can take it when a worker is available; time spent queued is already part of the client’s wait.
2. The **Scheduler** gives the **Worker** CPU time. A thread being ready to run does not mean it is executing.
3. If the cgroup has spent its allowance, the **Scheduler** throttles its work. When runtime becomes available again, the **Worker** is eligible to run, but it still needs a turn on an allowed CPU. If there is runtime left, this step does not occur.
4. The **Worker** calls `FileChannel.write`. The **Filesystem** can accept the bytes into its file cache and return before the data reaches storage.
5. The **Worker** calls `FileChannel.force(true)`. The **Filesystem** sends outstanding writes and any required flushes to the **Block device**, the kernel’s interface to the storage device in this example.
6. The **Block device** reports completion to the **Filesystem**. Once the sync requirements are met, the **Filesystem** lets the sync call return when the **Worker** runs again.
7. After the channel closes and the temporary file is deleted, the **Worker** sends the HTTP 200 headers and body to the **Client**, then closes the exchange.

### CPU: Ready to Run Is Not Running

Linux keeps runnable work in scheduler queues. A runnable thread may be executing now or waiting for a CPU. The cgroup CPU controller adds a second constraint: `cpu.max` gives a maximum amount of aggregate runtime per period, both in microseconds. A setting of `50000 100000` allows 50,000 microseconds of CPU time per 100,000-microsecond period. Two workers running at once can consume that allowance faster than one. When the group runs out, eligible work can be held back even if another CPU is idle.

That distinction explains a misleading thread dump. Java’s `RUNNABLE` state does not mean a thread was on a CPU at the instant of the dump. It can be waiting for the scheduler, and Java also does not report every native wait as a distinct Java thread state. Use Linux interval measurements to find threads using CPU and quota counters to find throttling. Use a JVM recording to find which code ran.

### Memory: An Object Allocation Is Not a Physical Page Allocation

HotSpot can allocate many small objects by advancing a pointer within a thread’s slice of the Java heap. It does not ask Linux for physical memory for every object. The JVM works with *virtual addresses*, and Linux backs those addresses with memory in units called *pages*. Accessing a page that is not yet mapped can trigger a *page fault*, which is a normal way to establish that mapping. A page fault does not, by itself, mean data had to come from disk.

When memory gets tight, Linux can try to *reclaim* pages: for example, it can discard clean file-cache pages that can be read again. Dirty pages contain changes that have not yet reached storage, so they cannot simply be discarded. At a configured `memory.high` boundary, allocations can be slowed by reclaim even though the service is below `memory.max` and nothing has been killed. The thread paying that cost can be a request worker.

Garbage collection is a separate mechanism. The JVM recovers heap space occupied by objects the application can no longer reach. That can make space available for the next Java allocation without immediately reducing the process’s resident memory, meaning its pages currently in RAM. A garbage collection pause, a cgroup reclaim stall, and a kernel kill for lack of memory are three different events with different fixes.

### Disk: A Write Can Return Before Storage Is Done

The *page cache* is RAM the kernel uses to hold file contents. For ordinary buffered writes, the kernel copies bytes into cached pages and marks them dirty. *Writeback* is the process of sending those changes to storage. It can run asynchronously, and if dirty data accumulates fast enough, a writer can be slowed before it ever calls `force`.

On a local filesystem with the Linux OpenJDK provider, `FileChannel.force(true)` requests a file sync through `fsync`. Its elapsed time can include filesystem work, storage queueing, device completion, and the worker’s wait to run again. The call concerns the file; it is not a recipe for making a new directory entry survive every crash. The lab deletes the temporary file and makes no persistence promise about the receipt itself.

### See It Yourself

Start the recording as the same user as the JVM. During the 30-second window, run some price requests and at least one receipt request from another terminal. Read the recording after it finishes. Use a location that the target JVM can write to.

```bash
trace_dir=$(mktemp -d "$PWD/.checkout-jfr.XXXXXX")
trace="$trace_dir/checkout.jfr"
"$JAVA_HOME/bin/jcmd" "$pid" JFR.start \
  name=triage settings=profile duration=30s filename="$trace"

# After the recording finishes:
"$JAVA_HOME/bin/jfr" summary "$trace"
"$JAVA_HOME/bin/jfr" print \
  --events 'jdk.ExecutionSample,jdk.GarbageCollection,com.example.debugging.ReceiptSync' \
  "$trace"
```

Look for price handler frames in execution samples, garbage collection events in the request window, and elapsed time in `ReceiptSync`. A sample shows where execution was observed, not how long that request sat in a queue. The custom event measures only the sync call, and it records elapsed time even if the call fails. Compare it with the client result and the kernel readings before deciding what caused the delay.

**Key points**
- Cgroup throttling can hold runnable workers back on an otherwise idle machine.
- JVM garbage collection and Linux page reclaim free different resources.
- A buffered write and a file sync answer different completion questions.

## Read Production Signals in the Right Scope

Use the following checks as parallel lines of inquiry. A slow file sync can occupy workers, a worker shortage can queue price requests, and Linux reclaim can add I/O at the same time. Finding one busy resource does not clear the others.

```mermaid
flowchart TD
    A["Incident window"] --> B["CPU scheduling"]
    A --> C["Memory stalls"]
    A --> D["Disk capacity and waits"]
    B --> E["Thread and quota readings"]
    C --> F["Heap and cgroup readings"]
    D --> G["Mount and device readings"]
```

1. Use the **Incident window** for **CPU scheduling** to check whether workers ran or waited to run.
2. Use that same **Incident window** for **Memory stalls** to check whether reclaim or collection overlapped slow requests.
3. Use the **Incident window** for **Disk capacity and waits** to separate write failures from successful but slow I/O.
4. Test **CPU scheduling** with **Thread and quota readings**. High thread CPU and growing cgroup throttling describe different parts of the delay.
5. Test **Memory stalls** with **Heap and cgroup readings**. The heap explains Java objects; the group covers more than Java objects.
6. Test **Disk capacity and waits** with **Mount and device readings**. A mount can be full while its backing device is idle, or have free space while the device is slow.

### CPU: Check the Allowance and the Workers

`pidstat`, `mpstat`, and `iostat` come from the Linux `sysstat` package. In this example, the two cgroup readings bracket the thread measurements. If you also need to tell whether one logical CPU is saturated while others sit idle, run `mpstat` in a second terminal during the same window.

```bash
uptime  # Wrong as a verdict: host load does not identify a service quota.

cat "$cg/cpu.max"  # Right scope: the service's configured CPU bandwidth.
snapshot_cpu() {
  date --iso-8601=seconds
  cat "$cg/cpu.stat" "$cg/cpu.pressure"
}
snapshot_cpu
pidstat -u -t -p "$pid" 1 5
snapshot_cpu

# Run concurrently in another terminal when you need per-CPU readings:
mpstat -P ALL 1 5
```

In `cpu.stat`, divide the change in `usage_usec` by elapsed microseconds to express usage in CPU equivalents: `1` means one logical CPU busy throughout the interval. Changes in `nr_throttled` and `throttled_usec` reveal throttling activity; neither tells you how long a particular customer waited. If this group shows no local cap, check `cpu.max` in its parent groups too. Also check `cpuset.cpus.effective`, where exposed, for the CPUs the group can actually use.

Linux *pressure stall information* (PSI) measures time lost to resource stalls. In a pressure file, `some` tracks time with at least one task stalled on the resource on a CPU. Linux aggregates those per-CPU measurements using non-idle-time weights and reports the cumulative result in microseconds as `total`. Compare the totals across your window rather than treating them as utilization. PSI files are not available on every system. A missing file is not a zero reading.

### Memory: Find Where the Budget Went

Resident set size (`RSS`) is the RAM mapped by one process, including shared pages. Proportional set size (`PSS`) divides shared pages among the processes mapping them. Neither is the size of the live Java heap, and neither replaces cgroup accounting. Inspect all three views when you need to tell a Java heap problem from a process or service budget problem.

```bash
free -h  # Wrong scope for a JVM leak: this describes the host.

cat "$cg/memory.current" "$cg/memory.high" "$cg/memory.max"
cat "$cg/memory.events" "$cg/memory.pressure"  # Compare before and after.
awk '$1 ~ /^(anon|file|slab)$/ { print }' "$cg/memory.stat"
awk '/^(Rss|Pss|Anonymous|Swap):/ { print }' "/proc/$pid/smaps_rollup"
"$JAVA_HOME/bin/jcmd" "$pid" GC.heap_info
```

`memory.current` includes the group and its descendants. In `memory.stat`, `anon` describes anonymous memory, such as much of the JVM heap; `file` accounts for cached file data and includes memory-backed files; and `slab` accounts for memory used by kernel objects. These are clues, not a formula for deriving Java heap use. A growing `high` count in `memory.events` alongside memory pressure points toward reclaim at the high boundary. A growing `oom_kill` count tells you that a process was killed by a kernel out-of-memory killer. The kernel log and the group hierarchy help establish which process died and where the limit was hit. A Java `OutOfMemoryError` is not the same event.

If the heap stays flat while the process grows, compare HotSpot’s Native Memory Tracking (NMT) readings. NMT must be enabled at JVM startup, as in the lab. It costs resources and does not account for every native allocation, so use it to test a specific hypothesis rather than expecting its totals to match RSS.

```bash
"$JAVA_HOME/bin/jcmd" "$pid" VM.native_memory baseline

# Repeat after the process has grown under a comparable workload.
"$JAVA_HOME/bin/jcmd" "$pid" VM.native_memory summary.diff scale=MB
```

For example, growth in tracked thread memory sends you to the thread count before it sends you to the garbage collector. NMT’s *reserved* memory is address space set aside; *committed* memory is available for use by the JVM. Neither value proves that all of those pages are resident. Reading `smaps_rollup` also has a cost because the kernel must inspect the process’s mappings. Take targeted readings instead of polling it tightly.

### Disk: Distinguish Allocation Failure From I/O Delay

An *inode* is a filesystem record that holds information about a file. A filesystem can run out of available inodes with bytes left, so creating a receipt can fail with `ENOSPC` even when a byte-based display looks fine. Start with the exact directory the application writes to.

```bash
df -h /  # Wrong if receipts are on a different mount.

findmnt -T "$receipts" -o TARGET,SOURCE,FSTYPE
df -h -- "$receipts"  # Bytes available on the backing filesystem.
df -i -- "$receipts"  # Inodes available, where the filesystem reports them.
iostat -y -dx 1 5
```

`iostat` reports device activity. Its `await` measurements include time waiting in the device queue and time servicing the operation. A rising `await` and queue depth during slow sync events make a stronger storage case than `%util` alone. A device can service multiple requests in parallel, and virtual or stacked devices can show the same work at different layers. Check that you are looking at the device that serves the mount. `io.stat`, where exposed, reports cgroup I/O by device major and minor number; `lsblk` helps map those numbers. Buffered writeback attribution depends on filesystem support.

```bash
cat "$cg/io.stat" "$cg/io.pressure"
lsblk -o NAME,MAJ:MIN,TYPE

# When filesystem usage exceeds what visible files explain:
du -xsh -- "$receipts"
sudo lsof -a -p "$pid" +L1
```

`df` accounts for the filesystem, while `du` walks visible files under the directory you gave it. Those scopes are not interchangeable. One reason for a gap is an *unlinked* file: its directory entry is gone, but a process still holds it open, so the filesystem cannot yet release its blocks. The `lsof` command looks for such files held by this JVM. It does not rule out another process holding one on the same mount. Scope directory walks carefully on a busy filesystem; walking millions of entries adds work to the system you are measuring.

**Key points**
- Use thread CPU, quota deltas, and pressure together to distinguish execution from waiting.
- Read heap, process, and cgroup memory as separate views of the same incident.
- Check bytes, inodes, and I/O latency separately on the actual filesystem.

## What CPU, Memory and Disk Troubleshooting Is NOT

```mermaid
flowchart LR
    A["One alarming metric"] --> B["Check the request scope"]
    B --> C["Identify the wait or failure"]
    C --> D["Test one reversible change"]
```

1. Treat **One alarming metric** as a lead. **Check the request scope** before assuming the metric belongs to the affected service.
2. Use **Check the request scope** to **Identify the wait or failure** in the same window as the slow or failed requests.
3. Once you **Identify the wait or failure**, **Test one reversible change**. Measure the request outcome as well as the metric you expected to move.

### A Snapshot That Proves Causation

Host load average includes runnable work and work in uninterruptible sleep, often I/O waits. It is not a CPU utilization percentage. Likewise, a thread dump with several `RUNNABLE` workers is not proof of CPU saturation. Take readings while the problem is happening and check whether the suspected wait grows with the symptom. If the evidence does not fit, stop tuning that resource.

### A Reason to Grow the Heap

Growing `-Xmx` can help when the heap is genuinely too small for the objects the service needs to retain. It can also squeeze out memory for thread stacks, native allocations, and cached files without changing the group limit. A better starting point is to ask whether heap use after comparable collections is rising, or whether the service is simply allocating and collecting quickly. Do not take a large heap dump on the only struggling replica without budgeting for its pause and disk cost.

### Permission to Clear Caches or Weaken Durability

Clearing the host’s file cache changes conditions for every service and can turn subsequent reads into device I/O. Removing `force` from a receipt path might improve latency by changing when the application acknowledges a write, but that also changes what the service promises after a crash. If you need to reduce sync cost, first establish which writes must be durable and whether a design that groups several writes into one sync can keep that promise.

**Key points**
- A metric identifies a question; it does not establish the cause.
- A larger heap can make a cgroup memory problem worse.
- Preserve durability and shared-host behavior while testing a fix.

## Putting It All Together

Run a repeatable trial against the lab. First warm up the price endpoint and verify both handlers work. In a second terminal, run the following load while you gather CPU readings in the first. It creates at most four concurrent clients for 35 seconds. Each client sends its next request only after the previous one finishes. The trial is bounded, and a timeout exit status is expected when the duration expires.

```bash
timeout 35s bash -c '
  for ((worker = 0; worker < 4; worker++)); do
    (
      while :; do
        curl -fsS --max-time 5 --output /dev/null \
          --write-out "status=%{http_code} exit=%{exitcode} total=%{time_total}s\n" \
          http://127.0.0.1:8080/price || :
      done
    ) &
  done
  wait
'
```

```mermaid
flowchart LR
    A["Baseline at half a CPU"] --> B["Raise only the CPU quota"]
    B --> C["Repeat the request trial"]
    C --> D{"Did waits and latency fall?"}
    D -->|"Yes"| E["Check host headroom"]
    D -->|"No"| F["Restore the quota and recheck"]
```

1. At **Baseline at half a CPU**, capture request latency, completed work, errors, and cgroup counter changes while price requests run.
2. **Raise only the CPU quota** so the cgroup can consume more runtime without changing the code, heap, or receipt mount.
3. **Repeat the request trial** using the same client count, endpoint mix, and measurement window.
4. At **Did waits and latency fall?**, compare both the throttling signal and the client experience. A change in the counter alone is not enough.
5. If both improve, **Check host headroom**. More allowed CPU time is not reserved CPU time, and on a shared machine the change can move the delay to another service.
6. If they do not improve, **Restore the quota and recheck**. The limit may exist without being the cause of these slow requests.

```bash
sudo systemctl set-property --runtime checkout-lab.service CPUQuota=100%
cat "$cg/cpu.max"  # Verify the live cgroup setting before repeating the trial.

curl -fsS --max-time 5 --output /dev/null \
  --write-out 'status=%{http_code} total=%{time_total}s\n' \
  http://127.0.0.1:8080/price

# After the comparison:
sudo systemctl set-property --runtime checkout-lab.service CPUQuota=50%
sudo systemctl stop checkout-lab.service
```

The `curl` probe reports a single end-to-end request time. It is useful for checking the path, not for estimating the slow end of the latency distribution. Also, four clients that wait for each reply do not hold arrival rate constant: faster responses let them send more requests. Compare throughput as well as latency in the lab. For a production capacity comparison, hold the incoming request rate and mix steady, and check the slow requests, errors, and neighbor services before calling the change a fix.

If the CPU evidence does not hold, carry the same method to the next resource. For memory, distinguish repeated reclaim from growth in retained Java objects before changing a limit. For disk, distinguish allocation failure on the receipt mount from time spent waiting for sync before adding capacity. Write down what the request waited for, what observation tied it to the incident, and what happened when you changed one condition. That record makes the next incident easier to diagnose than a list of commands ever will.

**Key points**
- Change one constraint and verify it changed at the intended scope.
- Judge the result by latency, completions, and errors as well as resource counters.
- Before keeping a fix, check whether it moved pressure to another service.
