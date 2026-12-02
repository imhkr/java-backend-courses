# Heap, Stack and Metaspace

At the end of a traffic replay, an order quote service stops accepting requests. The error says `Java heap space`, even though the service runs in a container with a 1 GiB memory limit and `-Xmx512m`. The first number limits memory charged to the container. The second caps the Java heap, the area the JVM uses for objects.

The service saves an 8 KiB diagnostic preview for every quote. A snapshot of the heap shows that the preview list still holds quotes from hours ago. Keeping only the latest 1,000 previews fixes the failure without changing the heap limit.

The next replay fails on one unusually long pricing rule chain. This time the error is `StackOverflowError`: a worker thread runs out of room for nested method calls. The same rules succeed when the worker walks the chain in a loop.

Then a test that reloads pricing plugins exposes a third problem. The service keeps a `Class` object from each retired plugin. Keeping that object alive also keeps its defining class loader—the object the JVM used to define the plugin class—from being reclaimed. The quotes are no longer piling up, but the JVM’s internal descriptions of retired classes are.

**In HotSpot, the heap holds objects and arrays, thread stacks hold the execution state of active method calls, and metaspace holds much of the JVM’s internal metadata for loaded classes.**

## Three Areas, Three Lifetimes

The useful question is not just “Where does this go?” It is “What has to become unnecessary before the JVM can reclaim it?” For the quote service, the three answers are: no live path to the object, no active call that needs the frame, and no live owner that keeps an ordinary class loaded.

A method invocation has a *frame*: the execution state for that particular call. At the JVM bytecode level, a frame includes local variable slots and an *operand stack*, a temporary workspace for values that instructions consume and produce. A local variable can hold either a primitive value or a reference to an object. A reference identifies an object; it does not contain a copy of that object. Two calls to `quote` have separate logical frames, but either can pass its reference to the same shared archive.

An object’s *reachability* is whether the collector can follow a chain of references to it from a starting point called a *GC root*. A live reference in an executing thread is one such starting point. A quote can outlive the method that created it because a shared archive now supplies another path to it. Conversely, braces in the source code do not decide how long a local reference stays live: compiled code may stop needing it before the method returns.

*Class metadata* describes how the JVM loads and executes a type: it includes information about fields, methods, and bytecode. The JVM specification defines a logical *method area* for per-class structures. HotSpot’s metaspace is a native-memory implementation for much of that metadata, not another name for everything described by the method area. Native memory here means memory outside the Java heap. The `java.lang.Class` object visible to Java code, called a *class mirror*, is itself a heap object. In HotSpot, a class’s static reference fields are stored in its mirror; the objects those fields point to are on the heap too.

```mermaid
flowchart TD
    F["quote frame"] -->|"local reference"| Q["Quote object"]
    Q -->|"preview reference"| B["Preview byte array"]
    F -->|"executing method"| M["QuoteService method metadata"]
    Q -->|"class identity"| K["Quote class metadata"]
    C["Quote class mirror"] -->|"represents"| K
```
1. The **quote frame** carries a local reference to the **Quote object**. That lets the call work with the object without storing the whole object in the frame.
2. The **Quote object** holds a reference to the **Preview byte array**. As long as the quote is reachable through this path, so is the array.
3. The **quote frame** executes the method described by **QuoteService method metadata**. Calls use the same method description but have separate execution state.
4. The **Quote object** has the identity described by **Quote class metadata**. The JVM uses its class information to interpret the object’s layout and type.
5. The **Quote class mirror** is the Java object that represents the class described by **Quote class metadata**. The mirror and the metadata are not the same allocation.

The separation matters because the lifetimes scale differently. Double the number of stored previews and you retain more heap objects. Double the depth of the rule chain and the recursive worker needs more stack space. Load the same plugin through a new defining loader each time and you create new class identities and metadata, even when the class names and bytecode have not changed.

**Key points**
- A local reference and the object it names have different lifetimes.
- A method return ends a call; it does not free objects handed to another owner.
- A `Class` mirror is on the heap, even though much of the class metadata is in native memory.

## Follow a Quote Through the Service

To isolate the retention problem, give `QuoteService` a consumer through its constructor. A `Consumer` accepts a value and returns no result. This service creates the same quote regardless of whether the consumer stores it forever, keeps it briefly, or discards it. That lets you change the lifetime without changing the allocation site.

```java
package com.example.memory;

import java.util.function.Consumer;

public final class QuoteService {
    private final Consumer<Quote> publisher;

    public QuoteService(Consumer<Quote> publisher) {
        this.publisher = publisher;
    }

    public void quote(long orderId) {
        Quote quote = new Quote(orderId, new byte[8 * 1024]);
        publisher.accept(quote);
    }

    public record Quote(long orderId, byte[] preview) {}
}
```

The first archive looks reasonable if you test it with ten requests. Under sustained traffic its size depends on how long the process has been running, not on how many requests it is serving now.

```java
package com.example.memory;

import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;

import com.example.memory.QuoteService.Quote;

public final class UnboundedQuoteArchive implements Consumer<Quote> {
    private final List<Quote> quotes = new ArrayList<>();

    @Override
    public synchronized void accept(Quote quote) {
        quotes.add(quote); // Every accepted quote stays reachable.
    }
}
```

The second archive uses an `ArrayDeque`, an array-backed queue that allows access at both ends. When it is full, it removes the oldest entry before adding the new one. This is correct only because the archive is a recent diagnostic history. If the business must preserve every quote, eviction loses data; use durable storage and define what callers do when that storage cannot keep up.

```java
package com.example.memory;

import java.util.ArrayDeque;
import java.util.Deque;
import java.util.function.Consumer;

import com.example.memory.QuoteService.Quote;

public final class BoundedQuoteArchive implements Consumer<Quote> {
    private final int capacity;
    private final Deque<Quote> quotes = new ArrayDeque<>();

    public BoundedQuoteArchive(int capacity) {
        if (capacity < 1) {
            throw new IllegalArgumentException("capacity must be positive");
        }
        this.capacity = capacity;
    }

    @Override
    public synchronized void accept(Quote quote) {
        if (quotes.size() == capacity) {
            quotes.removeFirst(); // Drop the archive's reference to the oldest quote.
        }
        quotes.addLast(quote);
    }
}
```

```mermaid
flowchart LR
    S["QuoteService"] --> P["Quote consumer"]
    P -->|"unbounded run"| U["Unbounded archive"]
    P -->|"bounded run"| B["Bounded archive"]
    U --> K["All accepted quotes retained"]
    B --> L["Only the latest quotes retained"]
```
1. **QuoteService** passes every new quote to the **Quote consumer**. The service does not decide whether the quote survives the call.
2. In the unbounded run, the **Quote consumer** is the **Unbounded archive**. It appends each quote without removing any.
3. In the bounded run, the **Quote consumer** is the **Bounded archive**. It appends until capacity, then removes one old entry for each new one.
4. **All accepted quotes retained** means the **Unbounded archive** keeps a reference to every quote and, through each quote, to its preview.
5. **Only the latest quotes retained** means the **Bounded archive** keeps at most its configured number. Removing an entry makes the old quote eligible for collection only if no other live path reaches it.

With 1,000 entries, the bounded archive retains exactly 8,192,000 bytes of array payload once full. That excludes array headers, quote objects, the queue’s storage, and quotes still in flight. A count limit works here because each preview is the same size. For variable-size previews, set a byte budget as well. Both implementations also serialize updates to the archive; if workers queue on that lock at peak load, the count limit still holds, but request latency can rise.

Use a small program to run the same 12,000 quotes against either archive. It waits for you to attach diagnostic commands. The reachability fence keeps the archive reachable through the wait, even if the compiler can tell no later code will read its entries.

```java
package com.example.memory;

import java.io.IOException;
import java.lang.ref.Reference;
import java.util.function.Consumer;

import com.example.memory.QuoteService.Quote;

public final class MemoryProbe {
    public static void main(String[] args) throws IOException {
        if (args.length != 1) {
            throw new IllegalArgumentException("Use bounded or unbounded");
        }

        Consumer<Quote> archive = switch (args[0]) {
            case "bounded" -> new BoundedQuoteArchive(1_000);
            case "unbounded" -> new UnboundedQuoteArchive();
            default -> throw new IllegalArgumentException("Use bounded or unbounded");
        };

        QuoteService service = new QuoteService(archive);
        for (long orderId = 1; orderId <= 12_000; orderId++) {
            service.quote(orderId);
        }

        try {
            System.out.printf("PID: %d. Press Enter to exit.%n",
                    ProcessHandle.current().pid());
            System.in.read();
        } finally {
            Reference.reachabilityFence(archive);
        }
    }
}
```

Save the four types in source files named after their public classes. From that directory, compile them with the Java 25 JDK:

```bash
mkdir -p out
javac -d out QuoteService.java UnboundedQuoteArchive.java \
  BoundedQuoteArchive.java MemoryProbe.java
```

**Key points**
- The allocation site creates the object; the receiving code often determines how long it lives.
- Bound retained bytes, not just entry count, when payload sizes vary.
- Eviction is a business decision as well as a memory decision.

## Under the Hood

Trace `new Quote(orderId, new byte[8 * 1024])` on Java 25 HotSpot with G1 selected as the garbage collector. The Java compiler emits bytecode, the instructions the JVM executes. HotSpot can interpret those instructions or compile frequently executed code to machine code. The sequence below follows the bytecode-level call, so it describes the required effects without promising a physical frame or a particular allocation instruction in optimized code.

```mermaid
sequenceDiagram
    participant W as Worker
    participant V as HotSpot
    participant M as Metaspace
    participant H as Heap
    participant A as Archive
    W->>V: Invoke quote
    V->>V: Enter the quote frame
    V->>M: Use Quote class metadata
    V->>V: Ensure Quote is initialized
    V->>H: Allocate Quote
    V->>H: Allocate byte array
    V->>H: Set Quote fields
    V->>A: Pass the Quote reference
    V-->>W: Return to caller
```
1. **Worker** invokes `quote` in **HotSpot**, passing the service reference and the `long` order ID.
2. **HotSpot** enters the `quote` frame. In the bytecode view, the frame starts with the receiver and argument in local slots and an empty operand stack.
3. **HotSpot** uses **Metaspace** for the internal description of `Quote`. If the reference to the class has not been resolved, the JVM resolves it to the actual class, loading it if needed.
4. **HotSpot** ensures `Quote` is initialized before allocating its first instance. This is class initialization, which is distinct from running an instance constructor. Later calls can use what is already initialized.
5. **HotSpot** allocates the **Heap** space for `Quote`. The `new` bytecode comes before evaluation of the constructor arguments.
6. **HotSpot** allocates a separate byte array on the **Heap** using `newarray`. Java guarantees its elements initially contain zero.
7. **HotSpot** invokes the record constructor, which sets the **Heap** object’s order ID and preview reference. The constructor does not copy the array.
8. **HotSpot** dispatches `Consumer.accept` to the **Archive** selected at runtime. The archive publishes the quote to its own data structure by storing the reference there.
9. **HotSpot** returns control to **Worker**. The `quote` frame is no longer active; the archive’s reference can keep the quote and array alive.

### What Already Exists When the Call Runs

At startup, HotSpot reserves address space for the Java heap and makes an initial portion available for use. Reserving address space sets aside addresses; it does not make all of that memory resident in RAM. The heap can grow toward its configured maximum as the application allocates. A platform thread, an application thread backed by an operating-system thread, has a native stack before it enters `quote`. Calling another method normally uses more of that existing stack; it does not create a new stack.

Classes need not all be loaded at startup. In this probe the application class loader defines `QuoteService` and its nested record from the class path. HotSpot represents an ordinary class internally with an `InstanceKlass`. It organizes class metadata allocations around `ClassLoaderData`, an internal structure associated with loading classes. Resolving a class reference connects the bytecode’s symbolic name to the actual class. Once resolved, later quote calls do not parse the same class file or build fresh class metadata for each object.

### How a Worker Allocates Without a Global Lock

HotSpot can give a worker a *thread-local allocation buffer*, or TLAB, represented by `ThreadLocalAllocBuffer`. It is a slice of the shared heap reserved for that worker’s allocations, not a slice of its stack. For an allocation that fits, the worker advances the buffer’s next-free pointer and initializes the object in the space it just claimed. The check is against the buffer boundary; another thread does not need to approve every pointer advance.

If an allocation does not fit, HotSpot takes a slower path. It can refill the buffer or allocate outside it, depending on the request and the state of the heap. With G1, `G1CollectedHeap` manages the heap in regions. If allocation pressure calls for a collection, the worker may have to wait while collector threads do work. Fast allocation in the common case does not eliminate that cost. The bounded archive reduces retained memory, but `QuoteService.quote` still creates one quote and one array per request in this example.

### How the Collector Knows What Survived

HotSpot does not treat every machine word in a frame as a reference. For compiled code, an `OopMap` identifies reference locations in stack slots or registers at points where the JVM can inspect the frame. When G1 stops application threads at a *safepoint* to scan thread roots, it uses that information to find live references. This is why a source-level local can still be in scope without keeping its old object alive.

The archive’s storage gives the quote another path from a root. G1 also needs to find references into regions it collects without scanning every other region. To help it do that, HotSpot emits *write barriers*, extra work on relevant reference stores. An archive that has survived for a long time can store a reference to a newly allocated quote; the barrier helps G1 track such links. Returning from `quote` removes the call’s execution state, but the collector still sees the archive’s path.

### See It Yourself

Disassemble the service and then start the unbounded probe. `javap` shows what the compiler emitted, not the physical slots or registers chosen by the running JVM.

```bash
javap -classpath out -c -p com.example.memory.QuoteService

java -Xms32m -Xmx256m -XX:+UseG1GC \
  -XX:NativeMemoryTracking=summary \
  -Xlog:gc*,class+load=info,class+unload=info:file=memory.log \
  -cp out com.example.memory.MemoryProbe unbounded
```

In `javap`, find `new`, `newarray`, `invokespecial`, and `invokeinterface` in `quote`. They correspond to creating the instance, creating the array, invoking the constructor, and calling the consumer. In `memory.log`, look for the nested `Quote` class load and the heap usage recorded around collections. The log does not contain a line for each allocation. A class-unload event is not expected for a class still owned by the probe’s live application loader.

**Key points**
- A quote call reuses class metadata; it does not rebuild it for each instance.
- A TLAB belongs to one allocating thread but is part of the shared heap.
- The collector follows live reference paths, not source scopes or method returns.

## Diagnose the Limit You Actually Hit

Read the exception text or the process termination record before changing a flag. A stack failure, a heap failure, and a container kill can all look like “the service ran out of memory” from a load balancer. They point you toward different owners.

```mermaid
flowchart TD
    S["Memory failure"] --> H["Java heap space"]
    S --> T["StackOverflowError"]
    S --> M["Metaspace"]
    S --> C["Process killed"]
```
1. Start at **Memory failure** with the first concrete evidence: an exception message or a record of how the process exited.
2. **Java heap space** means a heap allocation could not be satisfied. Compare occupancy after collections under comparable load to separate a growing live set from a burst of allocation.
3. **StackOverflowError** means the thread could not extend the call stack as needed. Look for repeated frames and the input that drove the call depth.
4. **Metaspace** means HotSpot could not satisfy a class metadata allocation. Compare class-loader counts and metadata use across reloads, rather than starting with the number of quotes.
5. **Process killed** may leave no Java exception. Check the operating system or container record to confirm a memory kill before changing JVM limits.

### Bound Call Depth Instead of Buying More Stack

Each recursive call needs state that lasts until it returns. Here the addition must wait for the recursive result. A long enough chain can exhaust the stack even if there is plenty of room for the rule objects on the heap.

```java
package com.example.memory;

public final class RuleChain {
    public record Rule(long adjustmentCents, Rule next) {}

    public long recursiveTotal(Rule rule) {
        if (rule == null) {
            return 0;
        }
        return rule.adjustmentCents() + recursiveTotal(rule.next()); // One call per rule.
    }

    public long iterativeTotal(Rule first) {
        long total = 0;
        for (Rule current = first; current != null; current = current.next()) {
            total += current.adjustmentCents(); // Reuse the same frame for each rule.
        }
        return total;
    }
}
```

The loop uses call depth independent of chain length. It does not shrink the heap occupied by the rules or put a bound on CPU time, so validate the maximum chain length too. `-Xss` controls the stack-size setting for Java platform threads created by HotSpot. Increasing it can be reasonable for measured, legitimate call depth, but it also increases the address space budget per such thread. It only delays failure when the input can drive arbitrary depth.

### Retire the Loader, Not Just the Open JAR

Consider a loader that reads a plugin from a JAR, an archive of compiled classes and resources. The class should be defined by the new loader, not available from its parent. The example reads only the binary class name, such as `com.example.rules.HolidayRule`, and does not initialize the plugin. Keeping the returned name is sufficient. Keeping the `Class` object creates a path back to the loader.

```java
package com.example.memory;

import java.io.IOException;
import java.net.URL;
import java.net.URLClassLoader;
import java.util.ArrayList;
import java.util.List;

public final class PluginInspection {
    private final List<Class<?>> history = new ArrayList<>();

    public synchronized String inspectAndRetain(URL jar, String binaryName)
            throws IOException, ClassNotFoundException {
        try (URLClassLoader loader = new URLClassLoader(
                new URL[] {jar}, ClassLoader.getPlatformClassLoader())) {
            Class<?> type = Class.forName(binaryName, false, loader);
            history.add(type); // The long-lived history keeps the defining loader alive.
            return type.getName();
        }
    }

    public String inspectNameOnly(URL jar, String binaryName)
            throws IOException, ClassNotFoundException {
        try (URLClassLoader loader = new URLClassLoader(
                new URL[] {jar}, ClassLoader.getPlatformClassLoader())) {
            Class<?> type = Class.forName(binaryName, false, loader);
            return type.getName(); // The String does not point back to the loader.
        }
    }
}
```

Closing `URLClassLoader` releases resources used to load from the JAR. It does not unload already-defined classes. A real reload must also finish work using the old plugin and remove references from long-lived registries and threads, including any thread context class loader set to the old loader. Once the defining loader of an ordinary class can be reclaimed, its classes are eligible for unloading; that does not promise an immediate drop in committed metaspace.

`-XX:MaxMetaspaceSize` caps memory used for class metadata. `-XX:MetaspaceSize`, despite its name, sets the initial threshold at which metadata allocation can trigger a collection; HotSpot can adjust that threshold. Raising a cap can buy time during an incident. It does not change which code owns the retired loaders.

**Key points**
- Use a loop or enforce a depth bound before sizing stacks around recursive input.
- Closing a loader and making it unreachable are separate actions.
- Change a memory limit only after identifying the allocation or retention that reaches it.

## What JVM Memory Layout Is NOT

### Not a Map from Source Lines to Physical Addresses

The JVM defines how a program behaves, not where every intermediate result must sit in hardware. HotSpot can use *escape analysis* to determine whether an object is observable outside the code it is compiling. It can then use *scalar replacement*, treating fields of some objects as separate values instead of allocating the object as a unit.

```java
package com.example.memory;

public final class QuoteMath {
    private record Totals(long subtotal, long fee) {}

    public long includingFee(long subtotal, long fee) {
        Totals totals = new Totals(subtotal, fee);
        return totals.subtotal() + totals.fee(); // Only the two field values are needed.
    }
}
```

This is an opportunity for optimization, not a guarantee. `javap` can still show `new` even if optimized machine code has no allocation for `Totals`. That does not mean HotSpot must place the whole object on the stack. In contrast, the archive exposes the stored quote to future code, so the JVM must preserve the object that code can later observe.

### Not the Process Memory Bill

*Reserved* memory is address space set aside for possible use. *Committed* memory is memory the JVM has made available for use in a region; it is not necessarily all resident. *Resident* memory consists of pages currently in RAM for the process. These are different measurements. In particular, summing stack reservations does not tell you how much RAM the stacks are using.

The heap is only one part of the process. Native thread stacks, class metadata, the *code cache* where HotSpot stores compiled machine code, collector bookkeeping, and native I/O buffers can all consume memory outside it. For example, `ByteBuffer.allocateDirect` gives you a Java buffer object whose data storage is outside the Java heap. A container can hit its limit even while `GC.heap_info` reports heap headroom.

### Not One Reserved Native Stack per Virtual Thread

A *virtual thread* is a Java thread the JDK schedules onto a platform thread called a *carrier*. When mounted, a virtual thread runs on its carrier. When a supported blocking operation lets it suspend and unmount, HotSpot can store the suspended frames in heap objects called *stack chunks*. The carrier can then run something else. The diagram shows one possible run after dispatch, not every way a virtual thread can wait.

```mermaid
stateDiagram-v2
    [*] --> Mounted: scheduler assigns a carrier
    Mounted --> Unmounted: a wait can yield the carrier
    Unmounted --> Mounted: scheduler resumes the thread
    Mounted --> [*]: task returns
```
1. **Mounted** begins when the scheduler assigns a carrier. The virtual thread can now execute application code.
2. **Mounted** moves to **Unmounted** when a wait permits it to yield. Its suspended execution state stays available in heap stack chunks without occupying the carrier for the wait.
3. **Unmounted** moves back to **Mounted** when the scheduler resumes the virtual thread on an available carrier, which need not be the original one.
4. **Mounted** ends when the task returns. It is no longer an active task with calls to resume.

Do not multiply the virtual thread count by `-Xss` to budget native stack memory. Do count the carrier threads, and budget heap for parked tasks: suspended frames can still hold references to request data. Virtual threads reduce the need for a native stack per task; they do not make unbounded concurrency safe.

**Key points**
- Bytecode describes required behavior, not a physical allocation trace.
- Heap capacity, committed memory, and resident memory answer different questions.
- A parked virtual thread can retain heap data even when it releases its carrier.

## Putting It All Together

Use the same workload before and after a change. For the quote service, run the same quote count and preview size against both archives. For the rule evaluator, run the same deep chain. For plugin reloads, repeat the same sequence enough times to distinguish one-time class loading from growth on each reload.

```mermaid
flowchart LR
    A["Peak load failure"] --> L["Name the failing limit"]
    L --> E["Collect matching evidence"]
    E --> O["Change the owner of the growth"]
    O --> R["Repeat the workload"]
```
1. **Peak load failure** supplies the workload and time window. Keep the first exception or termination record so later symptoms do not hide the cause.
2. **Name the failing limit** distinguishes a failed heap allocation, call depth, metadata pressure, and a process memory limit.
3. **Collect matching evidence** means measuring the affected resource: objects after collection, repeated stack frames, class loaders across reloads, or memory charged to the container.
4. **Change the owner of the growth** means bounding the archive, removing depth-dependent calls, or releasing retired loaders, rather than raising an unrelated limit.
5. **Repeat the workload** checks both the fix and its cost. A smaller archive is not a successful change if evicting previews breaks a business requirement.

With the probe waiting, run these commands in another terminal. Use the PID it printed and run `jcmd` as the same user. The earlier launch enabled *Native Memory Tracking*, or NMT, which accounts for HotSpot memory by category; it is not a census of every native allocation in the process.

```bash
read -r -p 'Quote JVM PID: ' PID
jcmd "$PID" GC.heap_info
jcmd "$PID" VM.native_memory summary scale=MB
jcmd "$PID" VM.classloader_stats
jcmd "$PID" GC.class_histogram
```

Stop the probe with Enter, then rerun it with `bounded` as the final argument and repeat the commands using the new PID. The histogram counts objects and their own sizes by class, rather than showing who retains them. Compare `QuoteService$Quote` and `[B`, the JVM name for `byte[]`. The array row includes byte arrays unrelated to previews, so use it to compare the two runs, not as an exact archive meter. The histogram can trigger a collection and pause the application; use it deliberately on busy production instances.

For a reload problem, use `VM.classloader_stats` before and after comparable reloads and take an NMT difference for the same process. A rising metadata category points you toward class lifetimes but does not identify the Java reference keeping a loader alive. If the process is killed without a Java error, check the container’s memory events as well: on Linux with cgroup v2, `memory.events` in the service’s cgroup exposes an `oom_kill` counter. Compare its change around the incident, rather than treating a nonzero total as proof that the latest exit was a memory kill.

```bash
jcmd "$PID" VM.native_memory baseline
# After repeating the same reload cycle:
jcmd "$PID" VM.native_memory summary.diff scale=MB
jcmd "$PID" VM.classloader_stats
```

The goal is not a smaller number in every memory panel. It is a bounded lifetime where the application promises one: previews age out, rule evaluation does not grow the call stack with input length, and retired plugins stop owning class metadata. Size the JVM and the container after you understand those lifetimes.

**Key points**
- Match the measurement to the failed limit before changing flags.
- Compare retained objects and class loaders at equivalent points in the workload.
- Fix who keeps the memory alive; then budget for what genuinely needs to stay.
