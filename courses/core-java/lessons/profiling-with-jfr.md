# Profiling with JFR

At 14:03, the checkout service starts missing its 200 ms response target. Most requests still finish in 25 ms, but the slowest one percent take more than 400 ms. The service dashboard shows spare CPU. A request log shows a slow price lookup, but not what the Java thread was doing during that lookup.

You take a thread dump, a snapshot of what threads are doing at one instant. This one catches the pricing thread between requests. You need a history that covers the slow requests themselves, including time a thread spends waiting rather than running.

On the next occurrence, you save the last two minutes of a recording already running in the JVM. An event shows that a checkout thread spent 310 ms waiting to enter the price cache’s `synchronized` block. The monitor event names the thread that previously held the lock, and that thread's own price lookup event shows it was waiting on the pricing service at the time. The two events answer different questions: where the checkout thread waited, and what the lock holder was doing.

You move the remote lookup outside the cache lock, then repeat the same workload. This time you compare request latency, lock waits, and calls to the pricing service. The extra comparison matters: you do not want to buy lower lock contention by overwhelming the service that supplies the prices.

**Java Flight Recorder (JFR) is a JDK facility that records timestamped events from the JVM, JDK libraries, and application code so you can investigate what happened inside a running Java process.**

## Start With the Latency Question

A JFR *event type* defines what can be recorded: for example, a wait to enter a Java monitor, the lock used by `synchronized`. An *event* is one recorded occurrence with fields such as its time, duration, or thread. The fields depend on the type. Some events describe individual operations; others are samples, observations taken at intervals rather than a count of everything that happened.

Begin with a request or time window you care about. “Why was checkout slow from 14:03 to 14:05?” is a better question than “What is the hottest method?” If a thread spent most of the interval waiting, a list of frequently sampled Java stacks may say more about the rest of the service than about checkout.

```mermaid
flowchart TD
    Window["Slow request window"] --> Question["What consumed the time?"]
    Question --> Run["Sampled Java stacks"]
    Question --> Wait["Monitor contention and socket reads"]
    Question --> Pause["Garbage collection pause events"]
    Run --> Compare["Compare with request latency"]
    Wait --> Compare
    Pause --> Compare
```
1. **Slow request window** gives you the timestamps of the incident. Use the same time zone when comparing logs and recording output.
2. **What consumed the time?** gives you three kinds of evidence to compare: sampled stacks, recorded monitor contention and socket reads, and GC pauses.
3. **Sampled Java stacks** point to code worth inspecting. A `jdk.ExecutionSample` is not proof that the sampled thread was on CPU, and it does not time a method invocation.
4. **Monitor contention and socket reads** describe different operations. `jdk.SocketRead` measures a recorded read call, not necessarily time waiting for network data. A nonblocking client can wait for readiness outside that call. Compare durations and threads rather than adding the totals together.
5. **Garbage collection pause events** show whether a pause overlapped the slow requests. An overlap is a lead, not proof that the pause accounts for the entire delay.
6. **Compare with request latency** brings all three paths back to the original symptom. An event outside the affected interval does not explain the incident just because it is large.

For a running Java 25 service, use the JDK’s `jcmd` utility to send diagnostic commands to its JVM. Substitute the PID and an existing incident directory writable by the service. The recording name, `checkout`, lets you distinguish this recording from others in the same JVM.

```bash
jcmd -l
pid=18420
capture=/var/tmp/checkout-incident.jfr

jcmd "$pid" JFR.start name=checkout settings=default disk=true maxage=20m maxsize=256m
jcmd "$pid" JFR.check name=checkout
jcmd "$pid" JFR.dump name=checkout maxage=2m filename="$capture"
jfr summary "$capture"
jcmd "$pid" JFR.stop name=checkout
```

Start the recording *before* the interval you want to retain. `settings=default` selects the JDK’s general-purpose settings profile, a preset that controls which event types are recorded and how. `disk=true` lets JFR keep recording data on disk. `maxage` and `maxsize` control how much history JFR retains by evicting whole chunks; the size limit can shorten the available window. `JFR.dump` saves a snapshot without stopping the recording. Its `maxage=2m` selects retained chunks that overlap the requested window, so the file can also contain events older than two minutes. Run `JFR.stop` only when you no longer need to collect more history.

`jfr summary` is a good first read. It shows event counts, not causes. A zero count can mean the event type was disabled, the relevant occurrences fell below a duration threshold, or the selected window did not contain them. A *threshold* is the minimum duration an occurrence must meet to qualify for recording. Check the settings before interpreting silence.

**Key points**
- Start with a request window and a question about where the time went.
- A thread dump is a snapshot; a JFR recording is a history of selected events.
- A rolling recording can retain the lead-up to an incident, but it cannot recover events from before it started.

## Record the Checkout Boundary

The JVM knows when a thread waits for a monitor, but it does not know that the thread is looking up a checkout price. Add an application event around that operation. The event supplies a business-level duration you can compare with lower-level waits recorded inside it. Keep one stable event name so scripts can recognize it across service versions.

The example uses an HTTP pricing endpoint that returns the price in cents as plain text. The wrapper sets an 800 ms request timeout. To set a separate timeout for establishing new connections, configure `HttpClient.Builder.connectTimeout(...)` when constructing the injected client. The event records whether the lookup succeeded, not the URL, response body, or customer identity.

```java
package com.example.checkout;

import jdk.jfr.Category;
import jdk.jfr.Event;
import jdk.jfr.Label;
import jdk.jfr.Name;

@Name("com.example.checkout.PriceLookup")
@Label("Checkout Price Lookup")
@Category({"Checkout"})
public final class PriceLookupEvent extends Event {
    @Label("Succeeded")
    public boolean succeeded;
}
```

```java
package com.example.checkout;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

public final class RemotePriceClient {
    private final HttpClient client;

    public RemotePriceClient(HttpClient client) {
        this.client = client;
    }

    public int fetchCents(URI endpoint) throws IOException, InterruptedException {
        HttpRequest request = HttpRequest.newBuilder(endpoint)
                .timeout(Duration.ofMillis(800))
                .GET()
                .build();
        HttpResponse<String> response =
                client.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() != 200) {
            throw new IOException("Pricing returned HTTP " + response.statusCode());
        }
        return Integer.parseInt(response.body().strip());
    }
}
```

Here is the version that produces the long monitor waits. It uses a map keyed by endpoint; one cache lock protects the map. The timing starts before the block so it includes time spent trying to enter it.

```java
package com.example.checkout;

import java.io.IOException;
import java.net.URI;
import java.util.HashMap;
import java.util.Map;

public final class LockedPriceCache {
    private final RemotePriceClient remote;
    private final Object cacheLock = new Object();
    private final Map<URI, Integer> prices = new HashMap<>();

    public LockedPriceCache(RemotePriceClient remote) {
        this.remote = remote;
    }

    public int lookupCents(URI endpoint) throws IOException, InterruptedException {
        PriceLookupEvent event = new PriceLookupEvent();
        event.begin();
        try {
            synchronized (cacheLock) {
                Integer cached = prices.get(endpoint);
                if (cached == null) {
                    cached = remote.fetchCents(endpoint); // Network I/O holds the lock.
                    prices.put(endpoint, cached);
                }
                event.succeeded = true;
                return cached;
            }
        } finally {
            event.end();
            event.commit();
        }
    }
}
```

```mermaid
flowchart TD
    Start["Begin PriceLookup"] --> Lock["Enter cache monitor"]
    Lock --> Check["Check cached price"]
    Check -->|Hit| Result["Set succeeded and select return value"]
    Check -->|Miss| Remote["Fetch price under lock"]
    Remote -->|Success| Store["Store fetched price"]
    Store --> Result
    Remote -->|Exception| Unlock["Exit cache monitor"]
    Result --> Unlock
    Unlock --> Finish["End and commit PriceLookup in finally"]
    Finish -->|Normal exit| Return["Return price"]
    Finish -->|Exceptional exit| Fail["Propagate exception"]
```
1. **Begin PriceLookup** marks the start of the application operation, before attempting to acquire the lock.
2. **Enter cache monitor** is where a checkout thread can wait for another thread using the same cache. The application event includes that wait.
3. **Check cached price** reads the map while holding the lock so other callers cannot change it during the check.
4. On a **Hit**, the code sets `succeeded` and evaluates the return value while still holding the monitor.
5. On a **Miss**, the fetch runs under the monitor. A successful fetch is stored before the code sets `succeeded` and evaluates the return value. If the fetch throws, `succeeded` stays false.
6. Both paths release the monitor before `finally` ends and commits the event. Only then does the caller receive the price or the exception. JFR can retain a failed lookup if the event qualifies.

Give the application event a duration threshold when starting a short diagnostic recording. This example records checkout lookups lasting at least 20 ms and enables monitor events with a 10 ms threshold. Quote the settings so the shell passes each one as a single argument.

```bash
jcmd "$pid" JFR.start name=price-diagnosis settings=profile duration=60s \
  filename=/var/tmp/price-diagnosis.jfr \
  '+com.example.checkout.PriceLookup#enabled=true' \
  '+com.example.checkout.PriceLookup#threshold=20ms' \
  'jdk.JavaMonitorEnter#enabled=true' \
  'jdk.JavaMonitorEnter#threshold=10ms'
```

These settings select evidence, not a random sample. The custom event tells you about qualifying slow lookups, but it does not count all lookups or give you a latency percentile for the endpoint. Keep request metrics for that. If you later add a field that requires expensive work to compute, call `event.end()` first and use `event.shouldCommit()` before computing the field. The end time is then available for the threshold check, and the field collection does not extend the measured operation.

**Key points**
- Start an application event at the boundary that answers the question you are investigating.
- Use `finally` to finish the measurement on successful and failed paths.
- Duration thresholds reduce event volume and bias the evidence toward longer operations.

## Under the Hood

Follow the custom event from its Java class to the file that `jfr` reads. There are three distinct costs: preparing the event type, recording an occurrence, and retaining or exporting the bytes. Only the second sits directly on the checkout path each time a qualifying event is emitted.

```mermaid
sequenceDiagram
    participant App as Checkout
    participant JVM as HotSpot JFR
    participant Buf as Thread buffer
    participant Disk as JFR repository
    participant Tool as jcmd
    App->>JVM: Use event type
    App->>JVM: Begin event
    App->>JVM: End and commit
    JVM->>Buf: Encode eligible event
    Buf->>JVM: Hand off buffered data
    JVM->>Disk: Write recording chunk
    Tool->>JVM: Request snapshot
    JVM->>Disk: Flush and read chunks
    JVM-->>Tool: Report dump result
```
1. **Checkout** uses the event type. **HotSpot JFR** prepares metadata and recording support for that class as it becomes known to the recorder.
2. **Checkout** begins the event on the caller’s thread. **HotSpot JFR** uses a JVM time source for the start timestamp.
3. **Checkout** ends the event and calls `commit()`. **HotSpot JFR** checks whether the event is enabled and meets the applicable duration threshold.
4. For an eligible event, **HotSpot JFR** encodes its fields into the **Thread buffer**. An ineligible event does not reach this step.
5. The **Thread buffer** hands off buffered data to **HotSpot JFR** as the recording advances. The handoff is not a disk write for each call to `commit()`.
6. **HotSpot JFR** writes data to the **JFR repository** in chunks, which are segments of a recording. The repository is the JVM’s working disk area for recording data, not the final incident file.
7. **jcmd** requests a snapshot from **HotSpot JFR** in the target process. The command does not copy the JVM’s live Java objects into a file.
8. **HotSpot JFR** flushes pending data as needed and uses retained chunks from the **JFR repository** to produce the dump at the requested path.
9. **HotSpot JFR** reports the result to **jcmd** after the dump operation. The original recording can keep collecting events.

### Event Type, Settings, and Timing

`PriceLookupEvent` extends `jdk.jfr.Event`. When HotSpot loads a JFR event subclass, JFR can instrument it with the recording implementation; the methods you call are not log statements. The class’s annotations and fields describe its metadata, including its stable name, label, category, and `succeeded` field. `jdk.jfr.EventType` is the Java API view of an event type. JDK event types such as `jdk.JavaMonitorEnter` already have their own metadata and recording sites; your application code does not need to emit them.

A recording started during JVM startup can collect class-loading events that occur while it is active, if those events are enabled. A recording started later with `jcmd` cannot recover those earlier class-loading events, but it can still report startup information such as the JVM start time in `jdk.JVMInformation` when that event is enabled. Starting either way establishes recording settings; it does not build a `PriceLookupEvent` instance per type at startup and reuse it for requests. The checkout code creates an event instance per call. An application event type can become known after the recording starts, when its class is loaded and registered.

`begin()` marks the start and `end()` fixes the duration. The time between them can include time the caller spends off-CPU: locked out of the cache, waiting on I/O, or simply not scheduled. `commit()` makes the recording decision and, when eligible, serializes the event. If stack tracing is enabled for a custom event, its stack is taken at commit, not reconstructed from where the thread spent the most time during the interval. That is why a price lookup stack identifies its instrumentation site, while a monitor wait stack identifies where a thread tried to enter a monitor.

### What the Built-In Events Measure

Contention on a Java monitor gives HotSpot a recording point for `jdk.JavaMonitorEnter`. That is a wait to acquire a monitor, not the time the owner held it. The previous owner, when available in the event, is a useful lead: match that thread and interval to other events. A monitor class by itself is weak evidence. In this example the lock is an `Object`; many unrelated locks in the process will report the same class. Use the stack to find `LockedPriceCache.lookupCents`.

A socket read event is recorded at a JDK I/O recording site. With Java’s HTTP client, the thread performing a socket read need not be the application thread calling `send`; the client can perform work on its own threads. A synchronous API at the call site does not imply that every internal operation runs on the caller. Match the interval to the checkout event, and corroborate the downstream call with request tracing or pricing-service logs when thread identity is not enough. An execution sample has different semantics again: it is an observation taken by the JVM’s sampler, not a begin/end measurement for that socket, monitor, or Java method.

### From Buffers to a File

Writing event data into a per-thread buffer avoids a file operation on each application call. HotSpot collects buffered data, and recorder work writes disk-backed recordings as chunks containing event data and the information needed to decode it. Buffering reduces work on the caller but does not make recording free. Emission consumes CPU, recording uses memory for buffers, and retaining chunks consumes disk. Stack traces add collection and encoding work. Those costs rise with event rate, not just with the number of types you enable.

On the read side, `jdk.jfr.consumer.RecordingFile` reads events from a completed file as `RecordedEvent` objects. Use a loop rather than loading all events into a collection when the file may be large. This reader selects the operation you care about and prints its start time, duration, thread, and outcome. The thread check keeps the reader usable even if an event does not carry a recorded thread.

```java
package com.example.checkout;

import java.io.IOException;
import java.nio.file.Path;
import jdk.jfr.consumer.RecordedEvent;
import jdk.jfr.consumer.RecordedThread;
import jdk.jfr.consumer.RecordingFile;

public final class ReadPriceLookups {
    private ReadPriceLookups() {
    }

    public static void main(String[] args) throws IOException {
        if (args.length != 1) {
            throw new IllegalArgumentException("Pass one .jfr file");
        }
        try (RecordingFile recording = new RecordingFile(Path.of(args[0]))) {
            while (recording.hasMoreEvents()) {
                RecordedEvent event = recording.readEvent();
                if (!event.getEventType().getName().equals("com.example.checkout.PriceLookup")) {
                    continue;
                }
                RecordedThread thread = event.getThread();
                String threadName = thread == null ? "<not recorded>" : thread.getJavaName();
                System.out.printf("%s %s %s succeeded=%s%n",
                        event.getStartTime(), event.getDuration(), threadName,
                        event.getBoolean("succeeded"));
            }
        }
    }
}
```

### See It Yourself

Set a debugger breakpoint on the `event.commit()` line in a local checkout process. Put one request on a cache miss, then send another request before the remote call returns. The breakpoint shows you the application’s recording boundary; remove it before measuring, because suspending threads changes the very waits you are studying. Repeat the requests during a short recording and inspect the result with the JDK’s `jfr` command.

```bash
capture=/var/tmp/price-diagnosis.jfr

jfr summary "$capture"
jfr metadata --events com.example.checkout.PriceLookup,jdk.JavaMonitorEnter "$capture"
jfr print --events com.example.checkout.PriceLookup,jdk.JavaMonitorEnter,jdk.SocketRead "$capture"
```

Use the metadata to identify fields before writing a parser. In the printed events, locate a slow `PriceLookup`, then look for a monitor wait on that checkout thread inside the same interval. If the checkout begins at 14:03:04.100 and waits for the monitor from 14:03:04.102 to 14:03:04.412, the wait accounts for 310 ms of that operation. You do not add it on top of the lookup duration. If there is no matching wait, inspect the settings and the other events rather than assuming the lock was uncontended.

**Key points**
- Event type preparation and recording settings are separate from per-request measurement.
- Eligible events are buffered before disk-backed chunks are written.
- Compare times, threads, and stacks together; no one field establishes causality.

## Fix the Lock and Bound the Capture

Move the price fetch outside the lock. The cache should still publish only one value for an endpoint, so check again when reacquiring the lock. This removes network latency from the critical section, the code that runs while holding the lock. It does not guarantee a single network call on a cold key.

```java
package com.example.checkout;

import java.io.IOException;
import java.net.URI;
import java.util.HashMap;
import java.util.Map;

public final class ShortLockPriceCache {
    private final RemotePriceClient remote;
    private final Object cacheLock = new Object();
    private final Map<URI, Integer> prices = new HashMap<>();

    public ShortLockPriceCache(RemotePriceClient remote) {
        this.remote = remote;
    }

    public int lookupCents(URI endpoint) throws IOException, InterruptedException {
        PriceLookupEvent event = new PriceLookupEvent();
        event.begin();
        try {
            synchronized (cacheLock) {
                Integer cached = prices.get(endpoint);
                if (cached != null) {
                    event.succeeded = true;
                    return cached;
                }
            }

            int fetched = remote.fetchCents(endpoint); // No cache lock during I/O.

            synchronized (cacheLock) {
                Integer existing = prices.putIfAbsent(endpoint, fetched);
                event.succeeded = true;
                return existing == null ? fetched : existing;
            }
        } finally {
            event.end();
            event.commit();
        }
    }
}
```

```mermaid
flowchart TD
    Read["Read under cache lock"] -->|Hit| Use["Use cached value"]
    Read -->|Miss| Fetch["Fetch without cache lock"]
    Fetch -->|Success| Recheck["Recheck under cache lock"]
    Fetch -->|Exception| Propagate["Propagate fetch exception after finally"]
    Recheck -->|Already present| Use
    Recheck -->|Still absent| Store["Store and use fetched value"]
```
1. **Read under cache lock** checks the map and ends its critical section before doing any remote work.
2. On a **Hit**, **Use cached value** returns the existing price without calling the remote endpoint.
3. On a **Miss**, **Fetch without cache lock** allows callers for other keys to proceed while this caller waits for I/O.
4. On **Success**, **Recheck under cache lock** uses `putIfAbsent` to make the second check and possible insertion while holding the lock. If the fetch throws, this caller skips the recheck and insertion, finishes the event in `finally`, and propagates the exception.
5. If a concurrent caller has **Already present** data in the cache, **Use cached value** returns the value already published. If the entry is **Still absent**, **Store and use fetched value** publishes this caller’s result and returns it.

Under a burst of requests for the same cold key, several callers can now fetch that key at once. Measure downstream call volume and errors after the change, not just checkout latency. If duplicate fills are too expensive, a per-key in-flight operation can let callers for one key share a fetch without blocking callers for unrelated keys. That adds failure cleanup and a policy for how long callers will wait. The example also omits price expiry and cache eviction; a small demonstration map is not a cache policy for a service with changing prices or unbounded keys.

Treat recording as another consumer of production resources. Starting a broad recording on every replica during an incident can raise CPU use and disk traffic just when the service has the least headroom. Start with a bounded general-purpose recording. For a focused capture, choose one affected instance, use a short duration, and enable only the extra events and stack traces your question needs. Stop a diagnostic recording you no longer need: if recordings overlap, the recorder can still collect an event requested by another active recording.

In a container, run the diagnostic command where it can see the JVM’s process and attach as the service user. A host PID and a container PID are not necessarily the same. The dump path is interpreted in the target JVM’s filesystem, so arrange for a writable location with enough space and a way to retrieve the file. A retention cap for the recorder is not a cleanup policy for exported `.jfr` files.

Keep recordings access-controlled. Event fields can expose stack traces, thread names, paths, and network details even if your custom event has only a Boolean. Do not put authorization headers, raw URLs, or customer identifiers into custom event fields. Give exported captures an incident owner and a deletion date.

**Key points**
- Remove remote I/O from a shared lock, then measure what the fix does to downstream traffic.
- Bound diagnostic captures by time and retained size; account for exported files separately.
- Verify process visibility, attach permissions, and writable disk space before an incident.

## What JFR Is NOT

```mermaid
flowchart TD
    Need["Question you need to answer"] -->|JVM activity in a window| Jfr["JFR recording"]
    Need -->|One request across services| Trace["Distributed trace"]
    Need -->|Small code change under control| Bench["Controlled benchmark"]
    Need -->|Objects retaining memory now| Heap["Heap dump"]
```
1. **Question you need to answer** determines which evidence to collect. You can use more than one tool for an incident, but each should answer a distinct question.
2. For **JVM activity in a window**, a **JFR recording** provides the selected events and samples from one Java process.
3. For **One request across services**, a **Distributed trace** follows a propagated request identity across process boundaries.
4. For **Small code change under control**, a **Controlled benchmark** repeats the operation under conditions designed to make implementations comparable.
5. For **Objects retaining memory now**, a **Heap dump** gives you the object references needed to inspect what keeps objects reachable.

### Not a Distributed Trace

A distributed trace records related operations across services by propagating an identifier with a request. JFR does not automatically connect checkout’s `HttpClient` call to the receiving pricing service’s work. Timestamps can narrow the search, but concurrent calls to the same destination can overlap. Use trace context or correlated service logs when you need to attribute downstream work to one request.

### Not a Benchmark

A recording can show that a method appears repeatedly in execution samples under production load. It cannot tell you that replacing the method saves a fixed number of nanoseconds per invocation. Sample counts are not call counts, and two incidents can have different traffic, cache states, or compiler activity. Use a controlled benchmark for a small code comparison, then use a service-level workload to see whether it moves the metric users notice.

### Not a Heap Dump

A heap dump describes objects and references at a point in time. JFR can show allocation activity and can provide clues about objects surviving over time, depending on the events you enable. It does not give you a complete object graph. If the question is “Which reference chain keeps this specific cache alive?”, inspect a heap dump. If the question is “When did allocation increase, and what code was active then?”, start with the recording.

**Key points**
- Use traces to follow a request across JVM boundaries.
- Use controlled measurements to compare implementations, not ratios of production sample counts.
- Use a heap dump for a full object-reference investigation.

## Putting It All Together

Make the conclusion testable: “Checkout threads wait for the price-cache monitor because a cache miss holds it during a remote call.” This statement predicts a stack, an interval, and a change after the fix. A useful recording lets you check those predictions and notice when one is wrong.

```mermaid
flowchart TD
    Alert["Mark slow checkout interval"] --> Save["Dump recent recording"]
    Save --> Match["Match lookup and monitor wait"]
    Match -->|Wait fits| Change["Test moving I/O outside lock"]
    Match -->|Wait absent or too short| Revise["Check settings and other causes"]
    Revise -->|Collect more evidence| Save
    Change --> Repeat["Repeat comparable load"]
    Repeat --> Compare["Compare latency and pricing calls"]
```
1. **Mark slow checkout interval** records the affected time and the instance that served the requests. You need both to select the right evidence.
2. **Dump recent recording** preserves the interval before it ages out of retention. Include enough lead-up to see what changed before the first slow request.
3. **Match lookup and monitor wait** checks whether the checkout thread waited in the cache, at the right time, for enough of the operation to matter.
4. If the **Wait fits**, look for evidence that the holder was fetching a price while it held the lock. **Test moving I/O outside lock** to see whether that change removes the wait under comparable load.
5. If the **Wait absent or too short** branch applies, **Check settings and other causes** prevents you from treating missing data as a verdict. If you need to **Collect more evidence**, return to **Dump recent recording** after enabling the relevant events and seeing the symptom again.
6. **Repeat comparable load** uses a similar request mix, concurrency, and initial cache state so the two runs answer the same question.
7. **Compare latency and pricing calls** checks both the intended improvement and the cost shifted downstream. Compare monitor waits using the same recording settings in both runs.

You can test the hypothesis without waiting for another production incident. In a staging service wired to `LockedPriceCache`, arrange for a cache miss on one endpoint to take long enough that a second lookup on a different endpoint overlaps it. The endpoints must be different: using the same endpoint would mix shared-lock contention with duplicate-fill behavior in the revised cache. Warm the JVM before the capture, then reset the cache between runs so startup work and prior entries do not decide the result.

Look for the treatment effect you actually expect. With `LockedPriceCache`, the second request can wait for the first request’s fetch before it even checks its own cache entry. With `ShortLockPriceCache`, the second request should no longer wait on that remote call *while entering this monitor*. It may still be slow for another reason, such as downstream capacity. Then run a separate same-key burst to quantify duplicate fetches. Keeping those two tests separate makes it possible to say which behavior changed and what it cost.

The first useful output from JFR is not a chart. It is a defensible explanation of a time interval: this request was slow, this thread waited here, this code held the lock, and a targeted change removed that wait under comparable load. Keep the recording and the workload description together so another engineer can challenge the conclusion or repeat it.

**Key points**
- Write a hypothesis that predicts a specific event, stack, and time interval.
- Compare before and after with the same recording settings and a comparable workload.
- Confirm that the fix removes the original wait without creating a worse problem downstream.
