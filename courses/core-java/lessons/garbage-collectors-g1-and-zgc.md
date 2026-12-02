# Garbage Collectors: G1 and ZGC

Your quote service keeps the last 4,096 quotes in memory. On a quiet day, it answers quickly. When traffic bursts, some requests take much longer, even though the history never grows past 4,096 entries. The question is not just how much memory the service keeps. It is how quickly the service creates new objects and how the runtime makes room for them.

Java objects normally occupy the *heap*, a memory area managed by the Java Virtual Machine, or JVM. When the service replaces a quote and nothing else can reach the old one, the old quote becomes eligible for collection. Its space does not necessarily become available at that moment. While the service keeps receiving requests, the JVM still has to identify and reclaim that space.

On HotSpot, the JVM used in this lesson, G1 does most of its object copying while application threads are paused. It does not normally copy the whole heap in one pause. It divides the heap into regions, collects selected regions, and does some of the work needed to identify live objects while the service runs.

ZGC changes where the service pays much of that cost. It can move live objects while application threads keep running. Now a request is less likely to wait for a large batch of copies to finish, but the copying still needs CPU and free space. If the service fills the heap faster than ZGC can make space, allocating threads can still wait.

**G1 and ZGC are HotSpot garbage collectors that reclaim heap space occupied by unreachable objects, but do different amounts of that work while application threads are paused.**

## The Allocation Budget

An object is *reachable* if the JVM can get to it by following references from a starting point it recognizes, such as a live reference on a thread’s stack. The objects still reachable are the *live set*. The 4,096 quotes in the history are part of that set. A discarded quote stops contributing to it only once the last path to that quote is gone.

The *allocation rate* is how many bytes the application allocates per unit of time. A service can have a small live set and a high allocation rate: replacing the contents of a 64 MiB history ten times creates 640 MiB of new payloads, even if the history never holds more than 64 MiB of payloads at once. A heap graph that repeatedly rises and falls can be normal for this workload. The size it falls back to under comparable conditions is often more informative than the height of a single peak.

Both collectors are *generational* in Java 25. They distinguish a *young generation*, where ordinary new objects start, from an *old generation*, which holds longer-lived objects. Moving a survivor into the old generation is called *promotion*. The design pays off when many objects die young: the collector can recover space frequently without repeatedly tracing every object that has been around for a long time.

```mermaid
flowchart TD
    ALLOC["Allocate quote"] --> YOUNG["Young generation"]
    YOUNG --> CHECK{"Still reachable at collection?"}
    CHECK -->|No| FREE["Space available for reuse"]
    CHECK -->|Yes| KEEP["Keep live quote"]
    KEEP -->|Survives long enough| OLD["Old generation"]
    KEEP -->|Still young| YOUNG
```

1. **Allocate quote** puts an ordinary new quote in the **Young generation**, where the collector can check it without collecting the entire heap.
2. **Young generation** leads to **Still reachable at collection?** when the collector examines the relevant part of the heap. An object’s age influences where the collector looks, not whether it may discard the object.
3. On **No**, the quote can go away. **Space available for reuse** is the result once the collector has reclaimed the memory containing it.
4. On **Yes**, **Keep live quote** preserves the object. A quote that **Survives long enough** can move to the **Old generation**; one that is **Still young** remains in the **Young generation** for a later collection.

*Headroom* is the free heap space available to absorb allocations and, when needed, hold copies of objects being moved. Suppose your service allocates 600 MiB per second during a burst. Over 400 milliseconds it asks for 240 MiB of new space. That arithmetic is not a heap-sizing rule: the collector may reclaim space during the burst, and moving survivors also needs space. It does explain why “our live data fits” does not mean “this heap is big enough.”

A *stop-the-world pause* suspends application work at coordinated safe points. *Concurrent* collection work overlaps application work; *parallel* collection work uses multiple collector workers. Those are independent properties. G1 can copy with several workers in parallel while the application is stopped. ZGC can copy with several workers while the application is running. Compare both request latency, the time a request takes, and throughput, the amount of useful work completed per unit of time.

**Key points**
- Live-set size measures what stays; allocation rate measures what keeps arriving.
- A generational collector can collect young objects without collecting the whole old generation.
- Concurrent work avoids some pauses, but it still needs CPU and headroom.

## Run the Same Workload Twice

Build a single-threaded quote generator to make the lifetimes visible. Each quote is a `byte[]` with 16 KiB of payload. One history retains every payload, which violates the requirement. The other uses a *ring buffer*, a fixed array whose write position wraps around and replaces the oldest entry.

```mermaid
flowchart TD
    GEN["Quote generator"] --> MODE{"History mode"}
    MODE -->|Unbounded| LIST["Growing list"]
    MODE -->|Bounded| RING["Fixed ring: overwrite oldest when full"]
    LIST --> CHECK["Read retained payloads"]
    RING --> CHECK
```

1. **Quote generator** allocates a new payload and passes it to the **History mode** chosen at launch.
2. **Unbounded** uses the **Growing list**, which adds a reference for every quote and never gives one up.
3. **Bounded** uses the **Fixed ring**. The write position advances and wraps independently of whether the insertion fills an empty slot or, once the ring is full, replaces the oldest reference.
4. After a completed run, either history reaches **Read retained payloads** and sums the first byte of each retained array. Matching the expected checksum is a sanity check for the bounded runs, not proof that their retained contents or executed work were identical.

Save these four files in the same directory. `QuoteHistory` lets both modes share the same payload-generation loop. Their storage and checksum work differ, so use bounded mode for both collector runs.

```java
package com.example.gc;

public interface QuoteHistory {
    void record(byte[] payload);

    long checksum();
}
```

```java
package com.example.gc;

import java.util.ArrayList;
import java.util.List;

public final class UnboundedQuoteHistory implements QuoteHistory {
    private final List<byte[]> entries = new ArrayList<>();

    @Override
    public void record(byte[] payload) {
        entries.add(payload); // Wrong: every quote remains reachable.
    }

    @Override
    public long checksum() {
        long sum = 0;
        for (byte[] payload : entries) {
            sum += Byte.toUnsignedInt(payload[0]);
        }
        return sum;
    }
}
```

```java
package com.example.gc;

public final class BoundedQuoteHistory implements QuoteHistory {
    private final byte[][] entries;
    private int next;

    public BoundedQuoteHistory(int capacity) {
        if (capacity <= 0) {
            throw new IllegalArgumentException("capacity must be positive");
        }
        entries = new byte[capacity][];
    }

    @Override
    public void record(byte[] payload) {
        entries[next] = payload; // Replace the oldest reference when full.
        next = (next + 1) % entries.length;
    }

    @Override
    public long checksum() {
        long sum = 0;
        for (byte[] payload : entries) {
            if (payload != null) {
                sum += Byte.toUnsignedInt(payload[0]);
            }
        }
        return sum;
    }
}
```

```java
package com.example.gc;

import java.util.Locale;

public final class QuoteWorkload {
    private static final int QUOTE_COUNT = 300_000;
    private static final int PAYLOAD_BYTES = 16 * 1024;
    private static final int HISTORY_CAPACITY = 4_096;

    public static void main(String[] args) {
        String mode = args.length == 0 ? "bounded" : args[0];
        QuoteHistory history = switch (mode) {
            case "bounded" -> new BoundedQuoteHistory(HISTORY_CAPACITY);
            case "unbounded" -> new UnboundedQuoteHistory();
            default -> throw new IllegalArgumentException("Unknown mode: " + mode);
        };

        long start = System.nanoTime();
        for (int quoteNumber = 0; quoteNumber < QUOTE_COUNT; quoteNumber++) {
            byte[] payload = new byte[PAYLOAD_BYTES];
            payload[0] = (byte) quoteNumber;
            history.record(payload);
        }
        long checksum = history.checksum();
        double elapsedSeconds = (System.nanoTime() - start) / 1_000_000_000.0;
        System.out.printf(Locale.ROOT, "mode=%s checksum=%d elapsed=%.3f s%n",
                mode, checksum, elapsedSeconds);
    }
}
```

Compile with a Java 25 JDK and run each collector in a fresh JVM. `-Xms` sets the initial heap size and `-Xmx` sets the maximum. Keeping them equal here removes heap growth as a variable; it is not a recommendation to fix every production heap at one size. `-Xlog` enables HotSpot’s unified logging, including collection and safepoint events in this example.

```bash
mkdir -p out logs
javac -d out QuoteHistory.java UnboundedQuoteHistory.java \
  BoundedQuoteHistory.java QuoteWorkload.java

java -Xms512m -Xmx512m -XX:+UseG1GC \
  '-Xlog:gc*,safepoint:file=logs/g1.log:uptime,level,tags' \
  -cp out com.example.gc.QuoteWorkload bounded

java -Xms512m -Xmx512m -XX:+UseZGC \
  '-Xlog:gc*,safepoint:file=logs/zgc.log:uptime,level,tags' \
  -cp out com.example.gc.QuoteWorkload bounded
```

The bounded history retains at most 64 MiB of payload bytes. The run allocates about 4.58 GiB of payload bytes in total, not counting object headers or references. Both bounded runs should print `checksum=522240`: the final 4,096 first-byte values contain 16 complete cycles through the unsigned byte values. The reported time is for this loop and its final checksum, not for serving HTTP requests. There is no fixed arrival rate, so the faster run can put *more* allocation pressure per second on its collector.

**Key points**
- Change only the collector when comparing the bounded runs.
- A fixed live history can produce many times its own size in allocations.
- Use this program to see collection activity, not to rank the collectors for a service.

## Under the Hood

At startup, `-XX:+UseG1GC` or `-XX:+UseZGC` selects the collector. HotSpot initializes the corresponding heap implementation, `G1CollectedHeap` or `ZCollectedHeap`, plus the structures and workers it needs to manage that heap. The choice also determines which *barriers* HotSpot uses: these are checks or bookkeeping attached to operations such as reading or writing an object reference. They are not Java method calls inserted into your source.

When the loop executes `new byte[PAYLOAD_BYTES]`, HotSpot needs space for an array header and the bytes. A common fast path uses a *thread-local allocation buffer*, or TLAB: a slice of the heap reserved for one allocating thread. If enough space remains, compiled code advances that thread’s allocation pointer and initializes the array. Other Java threads do not have to agree on the new pointer. When the buffer cannot satisfy the request, HotSpot takes a slower path; its runtime allocation machinery includes `MemAllocator::allocate`. It can refill the buffer or allocate outside it. If the heap cannot supply space, the collector policy determines how allocation proceeds.

The array’s lifetime then depends on references, not on the variable name `payload`. The store to `payload[0]` writes a primitive byte. The store to `entries[next]` writes an object reference and can require a barrier. That distinction matters: the collector need not read each of the 16 KiB of primitive payload to find more objects. It does need to account for the references in the history array.

### G1: Copy During Selected Pauses

G1 divides the heap into equal-sized *regions*. It assigns regions roles as needed. *Eden* is where ordinary young allocations begin; *survivor* regions receive objects that are copied but remain young. Old regions hold promoted objects and some large allocations. A *collection set* is the group of regions chosen for a particular collection.

A *safepoint* is a state in which HotSpot can safely perform work that needs a consistent view of Java execution. For a G1 evacuation pause, application threads stop making Java heap changes. Workers start from *roots*, the references the collector can begin tracing from, and from references into the collection set. *Evacuation* means copying the live objects out of the selected regions so their former space can be reused.

```mermaid
sequenceDiagram
    participant App as App
    participant Heap as G1 heap
    participant Copy as G1 workers
    participant Mark as G1 mark
    App->>Heap: Allocate in eden
    Heap->>Copy: Evacuate during a young pause
    Note over App,Copy: Young pause ends, application resumes
    Heap->>Copy: Evacuate during a concurrent-start young pause
    Note over App,Copy: Concurrent-start pause ends, application resumes
    Heap->>Mark: Run concurrent marking
    App->>Heap: Allocate and update refs
    Mark->>Heap: Prepare for remark
    Note over App,Mark: Remark pause
    Mark->>Mark: Do concurrent work before cleanup
    Note over App,Mark: Cleanup pause
    opt G1 proceeds to mixed collections
        loop Mixed collections
            Heap->>Copy: Evacuate young and selected old regions during a mixed pause
            Note over App,Copy: Mixed pause ends, application resumes
        end
    end
```

1. **App** allocates in eden. **G1 heap** supplies allocation space from young regions rather than committing a new region for every array.
2. **G1 heap** starts a young pause when the collector decides it is time to collect young regions. **G1 workers** trace live objects in the collection set and copy them to survivor or old regions.
3. **G1 workers** use forwarding information to coordinate copies and fix references to the new locations. **App** resumes after the pause with those references usable and the evacuated space available again.
4. A later young pause can be a *concurrent-start* pause. That same pause collects young regions and establishes the starting state for a concurrent marking cycle.
5. **G1 heap** begins concurrent marking with **G1 mark**, represented in HotSpot by `G1ConcurrentMark`. Marking records which objects are live so G1 can estimate how much space it could recover from old regions.
6. **App** keeps allocating and updating references through **G1 heap** while marking runs. Reference barriers supply information that would be lost if the marker simply read each field once as the application changed it.
7. **G1 mark** prepares **G1 heap** for *remark*, the pause that finishes marking and accounts for outstanding work.
8. **G1 heap** coordinates remark and, later, cleanup with **G1 workers**. They are distinct pauses, with concurrent work between them. After marking and cleanup, G1 has information about which old regions are worth collecting.
9. **G1 heap** asks **G1 workers** to run *mixed* pauses. A mixed collection evacuates young regions and selected old regions, not all old regions at once.
10. **G1 workers** finish copying and fixing references in each pause. **App** resumes between those pauses, so G1 can spread the old-region work over multiple collections.

How does a young pause find an old history array that points at a young quote? G1 does not want to scan the entire old generation on every young collection. `G1BarrierSet` supports a post-write barrier that can mark a *card* dirty. A card represents a small range of heap addresses. Dirty cards can be examined to maintain *remembered sets*, which tell G1 where to look for references into a region from elsewhere. This trades bookkeeping on reference writes for less scanning during collection.

Concurrent marking has a different requirement. If the collector has not yet visited an object and the application overwrites the last reference the marker would have followed, the marker could miss it. During marking, G1’s pre-write barrier can record the reference about to be overwritten. This preserves a conservative view of what was live at the start of marking. A quote that dies during the cycle can therefore remain counted as live for that cycle; immediate reclamation is not the goal of this bookkeeping.

### ZGC: Move Objects While Requests Run

ZGC is generational in Java 25. `ZCollectedHeap` manages allocation on heap subdivisions called *pages*, which are not necessarily operating-system pages. A young collection can focus on young pages. Collecting the old generation requires additional tracing work. In either case, much of the tracing and relocation happens while application threads are running.

Moving objects concurrently creates a problem that G1’s evacuation pause avoids. An application thread can load a reference from the history after the object has moved but before that history slot has been updated. ZGC stores metadata bits in heap references, a representation called a *colored pointer*. The bits help a *load barrier*, a check on reading a reference, decide whether the reference needs repair. A *store barrier*, a check associated with writing a reference, maintains marking information and records field locations that may contain old-to-young references.

```mermaid
sequenceDiagram
    participant App as App
    participant Heap as Z heap
    participant Worker as Z workers
    participant Barrier as Z barriers
    App->>Heap: Allocate on young pages
    Heap->>Worker: Start mark at safepoint
    Worker->>Heap: Trace live objects
    App->>Barrier: Store an object reference
    Barrier->>Heap: Track writes for GC
    Worker->>Heap: Finish mark and pick pages
    Heap->>Worker: Start relocation phase
    Worker->>Heap: Move live objects
    App->>Barrier: Load an object reference
    Barrier->>Heap: Resolve stale reference
    Barrier-->>App: Return usable address
```

1. **App** allocates ordinary objects on young pages provided by **Z heap**. As with G1, most small allocation operations do not require a collector worker to handle each object.
2. **Z heap** coordinates the start of marking at a safepoint. **Z workers** can then mark while the application runs.
3. **Z workers** trace live objects and update marking data associated with **Z heap**. ZGC can also process Java thread stacks concurrently instead of walking every stack in a single pause.
4. **App** stores a reference while that work is in progress. **Z barriers** apply the checks for that store.
5. **Z barriers** maintain information used by **Z heap** for marking and generational collection. For example, remembered-set bits can identify old field locations that a young collection should check.
6. **Z workers** finish marking and select pages to reclaim or relocate in **Z heap**. Finishing the mark includes a brief coordinated pause; choosing relocation candidates need not hold the application stopped.
7. **Z heap** coordinates the transition into relocation. **Z workers** can now move live objects while application work continues.
8. **Z workers** move live objects out of selected pages in **Z heap** and record forwarding information that associates old locations with new ones.
9. **App** loads a reference during this phase. The diagram shows a load interleaved with relocation: **Z barriers** can encounter a reference that still names an old location.
10. **Z barriers** use forwarding information associated with **Z heap** to resolve the stale reference when needed. The barrier can also repair the source field so a future load need not resolve the same stale value.
11. **Z barriers** return a usable address to **App** without changing the Java identity of the object. The application does not have to wait for every reference in the heap to be rewritten before it can use that quote.

HotSpot’s `ZBarrier` implements runtime barrier logic. Common cases are handled by checks in generated machine code; the runtime work is needed when those checks find a reference that requires more processing. ZGC thus trades some work on reference access and concurrent worker CPU for less copying in pauses. It still needs time and free space to make progress.

### See It Yourself

Read the two logs from the bounded runs. The event labels distinguish paused work from concurrent work; the uptime decoration shows when each event occurred relative to the start of its JVM.

```bash
grep -E 'Pause|Concurrent|Allocation Stall|safepoint' logs/g1.log logs/zgc.log
```

In G1, look for young pauses first. If a concurrent marking cycle and mixed collections occur, follow those events in order rather than treating every pause as the same kind of work. In ZGC, look for marking and relocation phases. If you see an `Allocation Stall`, an allocating thread waited for space; that wait is not the same as a pause that stops application threads together. Do not add concurrent phase durations to pause durations and call the result application downtime. Also check the safepoint entries: getting threads to a safepoint takes time of its own.

**Key points**
- G1 mainly evacuates selected regions with application threads stopped.
- ZGC uses reference barriers and forwarding information to support concurrent relocation.
- Pause time, concurrent work, and allocation stalls describe different costs.

## Choose With Production Evidence

Start with a service objective and a workload that can test it. The *99th percentile*, or *p99*, is a latency value at or below which about 99% of requests complete. If your objective is a p99 of 50 ms, measure it at the rate clients actually offer requests, including bursts. A client that sends its next request only after receiving the previous response can reduce the offered load exactly when the service falls behind. That can hide queueing that real clients would see.

```mermaid
flowchart TD
    TEST["Steady traffic and bursts"] --> MISS{"Latency objective missed?"}
    MISS -->|No| BASE["Keep the baseline"]
    MISS -->|Yes| TRACE["Compare requests and GC events"]
    TRACE --> CAUSE{"GC work explains the delay?"}
    CAUSE -->|No| OTHER["Investigate the request path"]
    CAUSE -->|Yes| COMPARE["Compare changes at equal load"]
```

1. **Steady traffic and bursts** test both sustainable throughput and how the service absorbs sudden allocation demand. **Latency objective missed?** checks the result at the required load.
2. On **No**, **Keep the baseline** unless there is another reason to change it, such as an unacceptable memory or CPU cost.
3. On **Yes**, **Compare requests and GC events** on the same timeline. A slow request and a long collection somewhere in the same test are not enough to establish a connection.
4. **GC work explains the delay?** asks whether you can account for time lost to pauses, allocation stalls, or competition for CPU. Check that explanation against repeated bursts.
5. On **No**, **Investigate the request path**. A lock, a downstream dependency, or a full queue can dominate latency even when the collector is working as intended.
6. On **Yes**, **Compare changes at equal load**. Try a collector change, additional headroom, or reduced allocation separately so you can tell which change helps.

For G1, `-XX:MaxGCPauseMillis` is a soft goal. A smaller target gives G1 less time to do work per pause; it does not make expensive copying fit a hard deadline. More frequent collections can cost throughput. If G1 repeatedly lacks space to copy survivors, it can fall back to a stop-the-world Full GC. Read the sequence leading up to that event before tuning the target.

For ZGC, short pauses are not sufficient evidence of a healthy service. Under a tight CPU quota, concurrent workers and application threads compete for the same compute time. If the free space runs out before workers can reclaim more, allocation stalls can drive request latency up even when every logged pause is short. Compare CPU consumption, completed requests, allocation stalls, and queue time rather than selecting the smallest pause in the logs.

Large transient arrays are worth investigating before either tuning exercise. In G1, an object larger than half a region takes the *humongous* allocation path. G1 uses contiguous old regions for that object, and unused space in its final region cannot be used for other allocations while the object occupies it. A burst of large arrays can therefore put pressure on the old generation even when nothing stores the arrays long term.

If a quote body can be forwarded without inspecting it all at once, change the allocation pattern instead of changing collector flags first. Both methods below copy the same bytes. The first accumulates the whole remaining stream in memory; the second uses one fixed-size working buffer and does not close the caller’s streams.

```java
package com.example.gc;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

public final class QuoteBodyTransfer {
    private QuoteBodyTransfer() {
    }

    public static void copyWholeBody(InputStream source, OutputStream destination)
            throws IOException {
        byte[] body = source.readAllBytes(); // Whole body occupies heap at once.
        destination.write(body);
    }

    public static void copyInChunks(InputStream source, OutputStream destination)
            throws IOException {
        byte[] chunk = new byte[16 * 1024]; // Bound this copy's working buffer.
        int count;
        while ((count = source.read(chunk)) != -1) {
            destination.write(chunk, 0, count);
        }
    }
}
```

Chunking limits this method’s buffer, not the total bytes accepted by the service or the number of requests copying at once. The input and output implementations may have buffers of their own. Keep request-size and concurrency limits as separate controls. Also check the protocol: a destination that must reject an invalid body before receiving any bytes needs a different design from a simple forwarding path.

**Key points**
- Compare at equal offered load, CPU limits, and memory limits.
- A G1 pause goal is not a deadline; short ZGC pauses do not rule out stalls.
- Reduce avoidable allocation before tuning around it.

## What a Garbage Collector Is NOT

Use three different investigations for three symptoms that are easy to label “a GC problem.”

```mermaid
flowchart TD
    SYM["Observed symptom"] --> LIVE["Growing live set"]
    SYM --> SLOW["Slow requests"]
    SYM --> RSS["High process memory"]
    LIVE --> OWN["Inspect object owners"]
    SLOW --> TIME["Compare event timelines"]
    RSS --> SPLIT["Separate heap and native memory"]
```

1. **Observed symptom** is what you can measure, not yet an explanation for why it happened.
2. For **Growing live set**, **Inspect object owners** to find what keeps the data reachable after it should have expired.
3. For **Slow requests**, **Compare event timelines** to distinguish time spent waiting for collection or allocation from time spent elsewhere.
4. For **High process memory**, **Separate heap and native memory** before deciding whether a heap setting can fix the problem.

### A Fix for Reachable Data

Run the intentionally unbounded history in a separate JVM. The workload tries to retain more payload than fits in the configured heap, so expect this process to fail rather than finish with a checksum.

```bash
java -Xms512m -Xmx512m -XX:+UseG1GC \
  '-Xlog:gc*:file=logs/unbounded.log:uptime,level,tags' \
  -cp out com.example.gc.QuoteWorkload unbounded
```

The list owns a reference to every payload until the run ends. The collector is correct to preserve them. With ZGC, the objects would still be reachable and the heap would still be too small. Even a larger heap only delays failure for an ongoing service that never removes quotes. The fix is the retention policy, implemented here by replacing a reference in a bounded history.

### A Guarantee About Request Latency

A collection pause affects the whole JVM’s ability to make application progress, but it is only one component of request latency. If requests arrive during a pause, they can wait in a queue and remain slow after application threads resume. A short pause can therefore have an effect that lasts longer than the pause itself. Conversely, a long request with no relevant pause or allocation stall may have spent its time waiting on a dependency. Compare the request’s arrival, queueing, and execution against the collector events before assigning the cost.

### A Cap on Process Memory

`-Xmx` limits the Java heap, not every allocation in the process. Thread stacks, compiled code, collector bookkeeping, and native buffers have memory costs outside the heap. *Resident set size* is the amount of a process’s memory currently resident in physical memory. It is neither heap usage nor necessarily the memory charge used to enforce a container limit.

For a long-running diagnostic instance, add `-XX:NativeMemoryTracking=summary` at startup if you want HotSpot’s breakdown of tracked memory. This has overhead and does not account for every third-party native allocation. With the process ID in `SERVICE_PID`, run these commands on Linux from an account that can attach to the JVM:

```bash
jcmd "$SERVICE_PID" GC.heap_info
jcmd "$SERVICE_PID" VM.native_memory summary
ps -o rss= -p "$SERVICE_PID"
```

The first command describes the heap. The second describes memory tracked by HotSpot, including ranges reserved for use and memory committed for use. Neither number is the same as resident memory, which the third command reports in KiB on Linux. If a container is being killed for memory, also check the container’s memory charge and limit directly.

**Key points**
- A collector cannot reclaim payloads that the history still references.
- Request delays can outlast a pause, or occur without one.
- Budget process and container memory separately from the Java heap limit.

## Putting It All Together

Return to the quote service with the 50 ms p99 objective. Fix unbounded retention or whole-body allocation first if either is present. Then establish what the service can sustain with G1. If it meets the latency objective during steady traffic and bursts and stays within its CPU and memory budgets, keep it. There is no requirement to reduce an already acceptable GC pause at the price of more CPU.

If repeated bursts miss the objective and the request timeline points to G1 evacuation pauses, test ZGC at the same offered load. Collector selection is a JVM startup decision, so put the change on a *canary*: a small group of service instances that gets representative traffic before a wider rollout. Compare it with the unchanged baseline, including request errors and throughput, so an apparent latency improvement does not come from completing less work.

```mermaid
flowchart TD
    BASE["Measure G1 baseline"] --> CANARY["Start ZGC canary"]
    CANARY --> LOAD["Observe steady load and bursts"]
    LOAD --> CHECK{"All budgets met?"}
    CHECK -->|Yes| EXPAND["Expand gradually"]
    CHECK -->|No| ROLLBACK["Return to baseline"]
```

1. **Measure G1 baseline** establishes request latency, throughput, resource usage, and collection behavior with the bounded history.
2. **Start ZGC canary** changes the collector on a small set of instances while leaving the application and resource limits the same.
3. **Observe steady load and bursts** checks both sustained operation and the moments when allocation demand is highest.
4. **All budgets met?** checks the service objective and the CPU and memory limits together. A smaller pause is not enough if the canary falls behind or stalls during bursts.
5. On **Yes**, **Expand gradually** and keep watching the same signals as the canary handles more traffic.
6. On **No**, **Return to baseline** and investigate the failed budget before changing another variable.

The decision is about which cost your service can afford. G1 concentrates evacuation work in pauses and spreads old-region collection across selected pauses. ZGC does more work while requests run and needs enough CPU and allocation headroom to keep up. What makes one the better fit is not the collector name or a single log entry. It is whether the service completes the required work, on time, within the resources it actually has.

**Key points**
- Keep G1 if it already meets the service’s latency and resource objectives.
- Test ZGC when evacuation pauses explain a repeatable latency problem.
- Roll out only after equal-load tests and a canary confirm the full budget.
