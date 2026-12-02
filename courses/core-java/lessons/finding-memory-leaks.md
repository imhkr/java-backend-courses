# Finding Memory Leaks

Your preview service renders a 256 KiB image and sends it to the caller. The requests succeed, but after a few hours the service starts pausing more often. Restarting it buys you time. The same traffic brings the problem back.

You measure the Java heap, the memory the Java Virtual Machine (JVM) uses for objects. It is normal for heap usage to rise while requests allocate images. What gets your attention is that more memory stays occupied after garbage collection (GC), even when the service finishes the same number of requests and goes idle.

You take two heap dumps, files that record objects and their references at a point in time. Both dumps contain image buffers. The second contains more, and the extra buffers belong to requests that have already finished. An active-request map still holds them.

You change the service so that it removes each buffer from the map when sending finishes, even if sending fails. The service still allocates the same size image per request. Under the same workload, completed requests no longer leave their images in the heap.

**A Java heap leak occurs when references still keep objects reachable after the application has no further use for them.**

## Read the Trend Before Taking a Dump

Start with the question that separates a leak from an expensive workload: **how much memory remains after the work is done?** A service that allocates quickly can have a high peak but return to roughly the same level each time it drains. A service that keeps one unnecessary image per completed request can have modest peaks at first and still run out of room.

Call the amount of heap used after comparable collections the *post-GC floor*. Compare it after similar amounts of completed work, at similar concurrency, and after the same kind of collection. A collection that reclaims mostly young objects is not a fair comparison with one that also reclaims long-lived objects. Use normal GC activity in production rather than forcing a collection at every observation.

Also distinguish used heap from *resident memory*, the pages of a process currently in physical memory. On Linux, a process reports this as resident set size, or RSS. The JVM process uses memory outside the Java heap, and it does not necessarily return heap pages to the operating system as soon as objects die. A rising RSS graph tells you to investigate; it does not tell you which memory is growing.

```mermaid
flowchart TD
    Work["Repeat comparable work"] --> Floor["Compare heap after GC"]
    Floor -->|"floor rises"| Retained["Investigate retained objects"]
    Floor -->|"floor holds"| Resident["Check resident memory"]
    Resident -->|"RSS rises"| Split["Separate heap and native memory"]
    Resident -->|"RSS holds"| Peaks["Check short-lived peaks"]
```
1. **Repeat comparable work** keeps request size, concurrency, and the amount of completed work comparable so you can tell a change in workload from a change in retention.
2. **Compare heap after GC** checks how much heap remains occupied after collections that can reclaim comparable kinds of objects.
3. If the floor rises, **Investigate retained objects** asks which objects survive and which references keep them alive. An intentionally warming cache can give the same early signal, so the trend is evidence, not proof.
4. If the floor holds, **Check resident memory** looks for growth that the used-heap reading cannot explain.
5. If RSS rises, **Separate heap and native memory** checks whether the JVM is keeping more heap pages resident or whether memory outside the heap is growing.
6. If RSS holds, **Check short-lived peaks** looks for bursts that briefly consume memory and increase GC work even though they do not leave objects behind.

Pick a workload unit you can count. For the preview service, use completed previews, not minutes since startup. If heap usage grows with completed previews while the number of active previews stays constant, you have a useful hypothesis: some part of the application is keeping a result beyond the request that needed it.

Control the variety of inputs too. A cache that sees 100 document IDs in one run and 100,000 in another has had two different workloads, even if the request counts match. Warm the application first, then repeat a known pattern long enough to distinguish a bounded warm-up from growth that continues with every round.

**Key points**
- Compare post-GC heap usage at equivalent workload and collection points.
- High allocation, a rising post-GC floor, and rising RSS are different signals.
- A rising floor tells you to find what survives and why; it does not establish a leak by itself.

## Make the Bug Repeatable

Strip the preview service down to one operation: allocate an image, track it while it is *in flight*, and publish it. In flight means the operation has started and has not finished. In this example, the publisher is synchronous: when it returns or throws, it is done with the array. That contract gives the service an exact point at which to stop tracking the image.

```mermaid
flowchart LR
    Request["Accept preview request"] --> Track["Track active buffer"]
    Track --> Publish["Publish preview"]
    Publish -->|"returns or throws"| Exit["Exit publish call"]
    Exit -->|"leaky version"| Keep["Keep map entry"]
    Exit -->|"fixed version"| Remove["Remove map entry"]
```
1. **Accept preview request** starts an operation with its own request ID and buffer.
2. **Track active buffer** stores the buffer under the request ID so an active operation can be found.
3. **Publish preview** passes the buffer to the synchronous publisher.
4. **Exit publish call** marks the end of the publisher’s use of the buffer, whether the call returns or throws.
5. **Keep map entry** is the leaky version: the map continues to reference a buffer that no active request needs.
6. **Remove map entry** is the fixed version: the service ends its ownership on both exit paths.

Save each public type in its own file under `src/com/example/memory`. The lab uses the same interface for both versions:

```java
package com.example.memory;

import java.util.function.Consumer;

public interface PreviewService {
    void render(long requestId, Consumer<byte[]> publish);

    int trackedRequests();
}
```

The wrong version uses a `ConcurrentHashMap`, a map that supports concurrent access. That makes the map safe to update from multiple threads. It does not tell the map when a request is finished.

```java
package com.example.memory;

import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Consumer;

public final class LeakyPreviewService implements PreviewService {
    private final ConcurrentHashMap<Long, byte[]> inFlight = new ConcurrentHashMap<>();

    @Override
    public void render(long requestId, Consumer<byte[]> publish) {
        byte[] preview = new byte[256 * 1024];
        preview[0] = (byte) requestId;
        inFlight.put(requestId, preview);
        publish.accept(preview); // Wrong: the map keeps the buffer after this call.
    }

    @Override
    public int trackedRequests() {
        return inFlight.size();
    }
}
```

The fixed version removes the specific mapping in `finally`, which runs on normal return and when an exception leaves the publish call. It also uses a `Semaphore`, a counter of available permits, to admit at most eight active previews. That limit solves a different problem: even with correct cleanup, hundreds of simultaneous requests could allocate hundreds of buffers before any request finishes.

```java
package com.example.memory;

import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.Semaphore;
import java.util.function.Consumer;

public final class FixedPreviewService implements PreviewService {
    private final ConcurrentHashMap<Long, byte[]> inFlight = new ConcurrentHashMap<>();
    private final Semaphore slots = new Semaphore(8);

    @Override
    public void render(long requestId, Consumer<byte[]> publish) {
        if (!slots.tryAcquire()) {
            throw new RejectedExecutionException("All preview slots are in use");
        }

        try {
            byte[] preview = new byte[256 * 1024];
            preview[0] = (byte) requestId;
            if (inFlight.putIfAbsent(requestId, preview) != null) {
                throw new IllegalArgumentException("Request ID already active: " + requestId);
            }

            try {
                publish.accept(preview);
            } finally {
                inFlight.remove(requestId, preview); // End ownership even if publishing throws.
            }
        } finally {
            slots.release();
        }
    }

    @Override
    public int trackedRequests() {
        return inFlight.size();
    }
}
```

The lab runs requests one at a time, so the permit limit does not explain any difference between the runs. Each `round` completes 64 requests with distinct IDs. `CRC32` computes a checksum from the bytes and keeps the checksum state, not the input arrays. The `fail` command makes the publisher throw so you can check cleanup on the failure path separately.

```java
package com.example.memory;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.function.Consumer;
import java.util.zip.CRC32;

public final class PreviewLeakLab {
    private static final int REQUESTS_PER_ROUND = 64;

    public static void main(String[] args) throws IOException {
        if (args.length != 1) {
            throw new IllegalArgumentException("Use leaky or fixed");
        }
        PreviewService service = switch (args[0]) {
            case "leaky" -> new LeakyPreviewService();
            case "fixed" -> new FixedPreviewService();
            default -> throw new IllegalArgumentException("Use leaky or fixed");
        };

        CRC32 checksum = new CRC32();
        Consumer<byte[]> deliver = checksum::update;
        long nextRequestId = 1;
        System.out.println("PID: " + ProcessHandle.current().pid());
        System.out.println("Commands: round, fail, quit");

        try (var input = new BufferedReader(
                new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
            String command;
            while ((command = input.readLine()) != null) {
                switch (command) {
                    case "round" -> {
                        for (int request = 0; request < REQUESTS_PER_ROUND; request++) {
                            service.render(nextRequestId++, deliver);
                        }
                        System.out.printf("tracked=%d checksum=%d%n",
                                service.trackedRequests(), checksum.getValue());
                    }
                    case "fail" -> {
                        try {
                            service.render(nextRequestId++, preview -> {
                                throw new UncheckedIOException(
                                        new IOException("Client disconnected"));
                            });
                        } catch (UncheckedIOException expected) {
                            System.out.printf("send failed; tracked=%d%n",
                                    service.trackedRequests());
                        }
                    }
                    case "quit" -> {
                        return;
                    }
                    default -> System.out.println("Use round, fail, or quit");
                }
            }
        }
    }
}
```

Read `trackedRequests()` when the lab is waiting for input and no request is running. At that point, the correct count is zero. In a real service with concurrent updates, a map size is a useful observation, not an admission rule. The semaphore makes the admission decision before the buffer allocation.

**Key points**
- A thread-safe collection does not manage the lifetime of the objects you put in it.
- Define the completion boundary and end ownership on success and failure.
- Bound simultaneous work separately from cleaning up completed work.

## Under the Hood

### From a Java line to a retained array

At startup, `PreviewLeakLab.main` creates one service and one empty map. On each request, `new byte[256 * 1024]` allocates a fresh array. The call to `ConcurrentHashMap.put` boxes the `long` request ID as a `Long` and puts the array reference in a map entry. `publish.accept(preview)` passes the same reference to the publisher; it does not copy the bytes.

A *GC root* is a starting point the JVM uses to find reachable objects. A live reference in a thread’s stack frame is one example. An object is *strongly reachable* when ordinary references connect a root to that object. While the lab waits for another command, `main` still needs its `service` reference for the next round. Following that reference shows why the collector cannot discard a completed preview.

```mermaid
flowchart LR
    Frame["Live main frame"] -->|"service"| Handler["LeakyPreviewService"]
    Handler -->|"inFlight"| Map["ConcurrentHashMap"]
    Map -->|"table"| Table["Map table"]
    Table -->|"bucket entry"| Node["Map node"]
    Node -->|"val"| Bytes["Preview byte array"]
```
1. **Live main frame** holds the `service` reference to **LeakyPreviewService** so the next command can reuse it.
2. **LeakyPreviewService** holds **ConcurrentHashMap** through its `inFlight` field, keeping the registry reachable for as long as the service is reachable.
3. **ConcurrentHashMap** holds **Map table** through its `table` field. The table is the internal array used to find entries by key.
4. A **Map table** slot leads to **Map node**. An ordinary bucket can reach the node directly or through other nodes in that bucket.
5. **Map node** keeps **Preview byte array** reachable through its `val` field. The publish call is over, but that does not change this reference.

The JVM does not infer from the name `inFlight` that an entry has expired. It sees a live reference chain. In the fixed version, `remove` breaks the map’s path to the buffer. If there is no other path, the buffer becomes eligible for collection. Its bytes are not necessarily reclaimed at the instant `remove` returns.

### From a diagnostic command to a heap dump

Use `jcmd`, a JDK command-line tool for sending diagnostic commands to a running JVM. For the lab, use the Java 25 JDK on the same machine as the target process. The following is the path for the default `GC.heap_dump` command on HotSpot, the JVM implementation used here.

```mermaid
sequenceDiagram
    participant Op as Operator
    participant Cli as jcmd
    participant Attach as Attach Listener
    participant VM as VM Thread
    Op->>Cli: Request GC.heap_dump
    Cli->>Attach: Send diagnostic command
    Attach->>VM: Submit dump operation
    VM->>VM: Collect and walk heap
    VM-->>Attach: Return from VM operation
    Attach-->>Cli: Return command result
    Cli-->>Op: Report result
```
1. **Operator** runs **jcmd** with the process ID and `GC.heap_dump`, giving the JVM a destination for the snapshot.
2. **jcmd** uses `com.sun.tools.attach.VirtualMachine` to attach to the target HotSpot process and sends the command to its **Attach Listener**. This is not a request handled by one of your service threads.
3. The **Attach Listener** handles the command in the target JVM. HotSpot’s `HeapDumpDCmd` invokes `HeapDumper`, which submits a VM operation to the **VM Thread**.
4. The **VM Thread** coordinates the operation at a *safepoint*, a point where Java application threads can be stopped so the JVM can inspect a consistent heap. By default the dump requests a full GC first, then walks the heap and records objects and roots.
5. The **VM Thread** returns control to the **Attach Listener** after the VM operation. The command does not finish until the dump work is complete.
6. The **Attach Listener** returns the command result to **jcmd**. The target process, not the `jcmd` process, writes the dump file.
7. **jcmd** reports the result to **Operator**, who can inspect the file without doing the graph analysis in the application JVM.

The file uses HPROF, a binary format that represents objects, arrays, classes, and roots. A dump might involve worker threads as well as the VM thread, but the application still pays for the safepoint and the dump. The option `-all` changes the question: it includes unreachable objects and does not request the initial full GC. Use the default for this lab so arrays awaiting collection do not obscure the arrays the map actually retains.

### From a large class to the object that owns it

A *class histogram* groups objects by type and reports instance counts and total *shallow size*: the bytes occupied by the objects themselves, not by the objects they reference. It can tell you that `byte[]`, shown as `[B` in a `jcmd` histogram, accounts for many bytes. It cannot say which arrays are previews or who still holds them.

Open the dump in a heap analyzer such as Eclipse Memory Analyzer. Start with its dominator tree, which organizes objects by the references that keep them alive. An object *dominates* a second object if every path from a root to the second passes through the first. The *retained size* of an object includes its own size and the sizes of the objects it dominates in the analyzed graph. A small map can therefore account for a large retained size.

Inspect the retained set of the preview map, then pick a representative array and follow a path to a GC root. When asking who owns the array, look for a strong path rather than a path through a reference the collector may clear. If a queue and the map both reference an array independently, the map does not dominate it. Removing the map entry alone will not make that array collectible. That is why the class total, the dominator tree, and the root path answer different questions.

### See It Yourself

The lab launch commands below enable GC logging. While the lab waits for input, run these commands from its working directory with `PID` set to the printed process ID:

```bash
jcmd "$PID" help GC.heap_dump
tail -f leaky-gc.log
```

Leave the log open, then take the first dump as shown in the final section. Match the dump to the full collection in the log by time. In the analyzer, find `LeakyPreviewService`, expand `inFlight`, and follow a preview array back to a root. The log shows the collection ran; the root path shows why the array survived it.

**Key points**
- GC follows references, not request boundaries or field names.
- A default HotSpot heap dump requests a full GC and records a graph for offline analysis.
- Use shallow size to find where bytes are, retained size to find what holds them, and root paths to explain why.

## Diagnose Without Making the Incident Worse

A heap dump is not a health check. It can pause a busy JVM and write a large file. During the pause, requests may accumulate upstream; when the replica resumes, it can face extra work from timeouts and retries. Start with existing heap, GC, and workload metrics. If you need a dump, take it from a replica you can remove from traffic without overloading the others, or reproduce the pattern in a controlled environment.

```mermaid
flowchart TD
    Signal["Confirm what is growing"] -->|"used heap"| Heap["Choose one heap snapshot"]
    Heap --> Prep["Check replica and disk"]
    Prep --> Capture["Capture and protect dump"]
    Signal -->|"RSS without heap growth"| Native["Check native memory evidence"]
    Native -->|"needed tracking is unavailable"| Restart["Plan tracked reproduction"]
```
1. **Confirm what is growing** uses comparable observations to distinguish Java object growth from process memory growth.
2. If used heap grows, **Choose one heap snapshot** starts with a single capture to locate candidate owners. Add a second if you need to show that a particular owner grows with the workload.
3. **Check replica and disk** verifies that the service can tolerate the pause and that the target process has a writable destination with room for the file.
4. **Capture and protect dump** takes the snapshot and handles it as sensitive data. Strings and byte arrays can contain credentials, request bodies, or customer documents.
5. If RSS rises without heap growth, **Check native memory evidence** compares process memory with the JVM’s view instead of taking another heap dump by default.
6. **Plan tracked reproduction** applies when the running JVM lacks the necessary measurements. Enable tracking on a controlled restart and reproduce the same workload.

On Linux, a quick point-in-time check can pair process RSS with HotSpot’s heap information. Do not treat two readings taken once as a trend.

```bash
ps -o pid,rss,comm -p "$PID"
jcmd "$PID" GC.heap_info
```

If you need a histogram, `GC.class_histogram` is useful for a type-level check. It can also be expensive and, by default, can trigger a collection. Run it deliberately on the selected replica or in the lab, not as a high-frequency scrape.

```bash
jcmd "$PID" GC.class_histogram
```

For memory outside the heap, HotSpot offers *Native Memory Tracking* (NMT), which accounts for memory in JVM categories such as thread stacks and class metadata. Enable it at startup; it cannot be turned on for an already running JVM. This separate lab launch enables summary tracking:

```bash
java -Xmx192m -XX:NativeMemoryTracking=summary \
  -cp out com.example.memory.PreviewLeakLab fixed
```

Use that process’s PID. Warm it up, mark a baseline, run more of the same workload, and compare:

```bash
jcmd "$PID" VM.native_memory baseline
# Repeat the workload before requesting the difference.
jcmd "$PID" VM.native_memory summary.diff
```

NMT distinguishes *reserved* address space from *committed* memory the JVM has made available for use. Neither number is a count of pages currently resident in RAM. NMT also does not account for every allocation made by third-party native code. If RSS continues to diverge from what the JVM reports, keep investigating at the operating-system level rather than rounding the discrepancy away.

Before shipping the preview fix, check the publisher’s contract. If `publish` hands the array to an asynchronous queue, its return marks a handoff, not completion. Removing the map entry may be correct, but releasing the permit at that point no longer caps the number of live images. To preserve the end-to-end limit, keep the permit until the sender stops using the buffer. If you use separate limits instead, budget for rendering, queued buffers, and active sends. A timeout that only stops the caller from waiting does not free a buffer still in use.

**Key points**
- Budget for pauses, disk space, and sensitive data before taking a heap dump.
- Use NMT for changes in tracked JVM memory, not as a substitute for RSS.
- Tie memory limits to actual ownership, especially when work moves across threads.

## What Finding Memory Leaks Is NOT

```mermaid
flowchart LR
    Alert["Memory alert"] --> Allocation["High allocation rate"]
    Alert --> Capacity["Heap ceiling reached"]
    Alert --> Process["Process memory growth"]
```
1. **Memory alert** starts the investigation but does not identify the memory involved or the reason for its growth.
2. **High allocation rate** describes how quickly objects are created. Check whether they survive after the workload drains before calling it a leak.
3. **Heap ceiling reached** means the heap has reached its size limit, not necessarily that an allocation has failed. Check what survives GC and whether that data is needed before deciding to add memory or fix ownership.
4. **Process memory growth** includes memory outside the used Java heap. Check which part is growing before choosing another heap tool.

### Not Finding the Busiest Allocator

An allocation profile shows where objects are created. That can identify expensive code, but it does not establish who keeps the objects. Both versions execute the same array-allocation expression for every request in the sequential lab. Under load, the fixed version can reject a request before allocating. Only one version retains the image after sending. If the map instead lived in a logging or callback component, the dominant allocation site could still be the renderer while the fix belonged to the other component.

### Not Making the Heap Bigger Until the Alert Stops

A larger heap can be the right capacity change for a measured, bounded working set—the data needed to serve a known workload. It can also buy time during an incident. It cannot make an unbounded registry bounded. In the leaky lab, each additional round still keeps 16 MiB of image payload, no matter what maximum heap size you choose. Forcing another collection will not break the map’s references either.

### Not Assuming Every Leak Is in the Heap

A service can retain memory outside the Java heap through direct buffers or native libraries. A container can also reach its memory limit and be killed without the JVM throwing a Java heap error. If the used-heap floor is steady while the process or container memory rises, inspect that evidence first. A clean-looking heap dump narrows the search; it does not clear the process.

**Key points**
- An allocation site tells you who created an object, not who retained it.
- More heap helps a capacity problem but does not correct a retention rule.
- Choose the diagnostic tool for the kind of memory that is growing.

## Putting It All Together

Run the same sequence against both versions. Keep the inputs, number of requests, and heap settings fixed. Capture at idle, when no request can legitimately own a preview. That makes the difference between the two runs much easier to explain than two arbitrary snapshots of a busy service.

```mermaid
flowchart LR
    Warm["Warm up one round"] --> Before["Capture baseline at idle"]
    Before --> Repeat["Complete four more rounds"]
    Repeat --> After["Capture again at idle"]
    After --> Inspect["Compare arrays and owners"]
    Inspect --> Fixed["Repeat with the fixed service"]
    Fixed --> Failure["Check the publish failure path"]
```
1. **Warm up one round** lets the program initialize its request path before you measure the change.
2. **Capture baseline at idle** records the objects that survive after the first round has finished.
3. **Complete four more rounds** adds 256 successful requests under the same conditions.
4. **Capture again at idle** gives the second snapshot the same completion boundary as the first.
5. **Compare arrays and owners** tests whether there are more preview buffers and whether the active-request map keeps them reachable.
6. **Repeat with the fixed service** tests the same hypothesis after changing the ownership rule.
7. **Check the publish failure path** verifies that an exception does not leave a buffer tracked.

Compile and start the leaky version in one terminal:

```bash
javac --release 25 -d out src/com/example/memory/*.java
java -Xms64m -Xmx192m -XX:+UseG1GC \
  '-Xlog:gc:file=leaky-gc.log:uptime,level,tags' \
  -cp out com.example.memory.PreviewLeakLab leaky
```

Enter `round` once. In a second terminal, run `read -r PID` and enter the PID printed by the lab. Create a private directory and take the baseline:

```bash
read -r PID
DUMP_DIR=$(mktemp -d /tmp/preview-leak.XXXXXXXX)
jcmd "$PID" GC.heap_dump "$DUMP_DIR/leaky-before.hprof"
```

In the first terminal, enter `round` four more times. Wait for the last count, then capture again from the second terminal:

```bash
jcmd "$PID" GC.heap_dump "$DUMP_DIR/leaky-after.hprof"
```

The tracked count goes from 64 to 320. That is 256 additional arrays of 256 KiB, or 64 MiB of extra payload, before array headers and map overhead. Do not expect the entire heap to grow by exactly that amount. In the dumps, look for that increase under the preview registry and confirm a strong path to a root for one of the arrays.

Enter `quit`, then start the fixed version:

```bash
java -Xms64m -Xmx192m -XX:+UseG1GC \
  '-Xlog:gc:file=fixed-gc.log:uptime,level,tags' \
  -cp out com.example.memory.PreviewLeakLab fixed
```

Enter one `round`, read the new PID in the second terminal, and take the fixed baseline. Enter four more rounds before taking the final dump:

```bash
read -r PID
jcmd "$PID" GC.heap_dump "$DUMP_DIR/fixed-before.hprof"
# Complete four more rounds in the lab terminal before taking this dump.
jcmd "$PID" GC.heap_dump "$DUMP_DIR/fixed-after.hprof"
```

The fixed count returns to zero after each round. The dump may still contain the map and its backing table; it should not contain a growing set of completed preview arrays owned by that map. Enter `fail` in the lab terminal. The publisher throws, and the tracked count still returns to zero.

For a production rollout, verify the same change with service measurements: the heap floor should stop climbing with completed previews, the number of tracked requests should fall as work drains, and rejections should stay within the service’s capacity policy. The success criterion is not “the heap looks smaller once.” It is “completed requests no longer own memory they cannot use.”

**Key points**
- Capture at repeatable workload boundaries and predict what should grow before comparing dumps.
- Prove the leak with a reference path and prove the fix with the same workload.
- Check cleanup after failures as well as after successful requests.
