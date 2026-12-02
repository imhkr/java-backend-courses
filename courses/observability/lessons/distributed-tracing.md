# Distributed Tracing

The checkout team gets a ticket: placing an order sometimes takes two seconds. The checkout log says the request succeeded. The inventory log says stock was available. Both services look healthy in isolation, and neither log tells you which inventory request belonged to the slow checkout.

The team adds a request ID to both logs. Now you can find the two requests, but you still have to reconstruct their timing. Did checkout start the inventory call immediately? Did inventory spend the whole two seconds working, or did checkout wait for a connection before inventory saw the request?

After instrumenting the call, you open one record of the slow checkout. It shows a checkout server operation, an outgoing HTTP call inside it, and inventory’s server operation inside that call. The outgoing call took 1.8 seconds, but inventory recorded only 80 milliseconds. You investigate the caller and the network path before tuning inventory’s database.

That record is a *trace*. Each timed operation in it is a *span*. The value of a trace isn’t that it proves why a request was slow. It shows which operations belong together, which ones waited on each other, and where you still need evidence.

**Distributed tracing records timed operations as related spans so you can follow a single request across process boundaries.**

## One Request, Three Spans

Suppose a client sends `GET /checkout/ABC-123` to Checkout. Checkout calls `GET /inventory/ABC-123` on Inventory before building its response. The two services run in separate JVMs. A Java object in Checkout cannot tell Inventory which operation is in progress; the caller must send that information over HTTP.

Every span has a *span ID*, which identifies that operation, and a *trace ID*, which identifies the trace it belongs to. A non-root span also records a *parent span ID*. The *root span* has no parent. In this example, assume the external client sends no trace headers, so the Checkout server span is the root. If the client supplied valid context, the Checkout server span could instead join an existing trace.

```mermaid
flowchart TD
    Root["Checkout server span"]
    Caller["Checkout HTTP client span"]
    Receiver["Inventory server span"]
    Root -->|"Parent of"| Caller
    Caller -->|"Parent of"| Receiver
```

1. **Checkout server span** covers the inbound request as seen by Checkout. It starts a trace when no valid upstream context is present.
2. **Checkout HTTP client span** is a child of **Checkout server span**. It measures the outgoing exchange as seen by Checkout, not the time Inventory reports spending on it.
3. **Inventory server span** is a child of **Checkout HTTP client span**. Inventory obtains that relationship from a request header. It keeps the trace ID but allocates its own span ID.

The two spans around the HTTP boundary are not duplicates. The client measures from the caller’s side; the server measures from the receiver’s side. A delay before Inventory sees the request may appear only on the client side. Conversely, a server may keep working after the caller times out. Parentage records causality, not a guarantee that every child finishes before its parent.

The data sent across the boundary is called *trace context*. It is a small set of identifiers and flags, not the completed spans. In the W3C Trace Context format, a `traceparent` header carries a version, trace ID, the sending span’s ID, and flags:

```text
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
```

For this call, `00f067aa0ba902b7` is the Checkout HTTP client span ID. Inventory uses that ID as its parent ID; it does not reuse it as its own span ID. The low bit of `01` indicates that the trace is sampled. *Sampling* selects which trace data to keep. Head sampling decides as a trace starts; tail sampling can decide later, after a collector receives spans. It is not a promise that those spans will reach storage.

Avoid creating a span for every Java method. A span earns its place when its duration, outcome, or relationship to another operation helps you make a decision. An outbound call is a good boundary because it crosses a process and can fail independently. A method that builds the response string is unlikely to tell you anything new.

**Key points**
- A trace ID groups spans; a parent span ID explains what caused each span to start.
- Client and server spans measure the same HTTP exchange from different sides.
- HTTP carries trace context, not the trace itself.

## Wire Two Spring Boot Services

Use two Spring Boot 4.2.0 applications, one for Checkout and one for Inventory. In both applications, let Spring Boot manage dependency versions. An *exporter* sends completed spans out of the application; here it uses OTLP, the OpenTelemetry Protocol. A *collector* is a separate process that can receive those spans and forward them to a tracing backend, where you query and view traces.

Add these dependencies to each application’s `pom.xml`. Only Checkout needs `spring-boot-starter-restclient`, which is shown in this fragment.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-restclient</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-opentelemetry</artifactId>
    </dependency>
</dependencies>
```

Spring Boot connects the web instrumentation to Micrometer Observation, which models the start and end of an operation and lets different handlers react to it. Micrometer Tracing turns the tracing-related observations into spans through the OpenTelemetry bridge. You do not need to write code to set `traceparent` or create the HTTP spans yourself.

Use this `application.yml` in Checkout. Inventory uses the same tracing settings and export endpoint, with `spring.application.name` set to `inventory`, `server.port` set to `8081`, and no `inventory` configuration block. The endpoint assumes an OTLP HTTP receiver on port `4318`. The applications can serve requests without it, but you need a working receiver and backend to inspect exported traces.

```yaml
spring:
  application:
    name: checkout
server:
  port: 8080
management:
  tracing:
    sampling:
      probability: 1.0 # Local exercise: sample every new trace.
  opentelemetry:
    tracing:
      export:
        otlp:
          endpoint: http://localhost:4318/v1/traces
inventory:
  base-url: http://localhost:8081
```

The controller in Checkout uses constructor injection. Inject the Boot-configured `RestClient.Builder` instead of creating a client directly. Boot customizes the injected builder with the observation registry, which holds the handlers that connect client observations to tracing.

```java
package com.example.checkout;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;

@RestController
public class CheckoutController {

    private final RestClient inventoryClient;

    public CheckoutController(
            RestClient.Builder builder,
            @Value("${inventory.base-url}") String inventoryBaseUrl) {
        this.inventoryClient = builder.baseUrl(inventoryBaseUrl).build(); // Keep Boot's instrumentation.
    }

    @GetMapping("/checkout/{sku}")
    public String checkout(@PathVariable("sku") String sku) {
        String stock = inventoryClient.get()
                .uri("/inventory/{sku}", sku)
                .retrieve()
                .body(String.class);
        return "Checkout for " + sku + ": " + stock;
    }
}
```

Inventory has no tracing code in its controller. Spring’s server instrumentation sees the incoming request before the controller runs. The fixed response keeps this example focused on the boundary; a real inventory service would look up stock and define how callers handle unavailable items.

```java
package com.example.inventory;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class InventoryController {

    @GetMapping("/inventory/{sku}")
    public String stock(@PathVariable("sku") String sku) {
        return "in stock";
    }
}
```

With the two applications running, make a request:

```bash
curl --fail --show-error http://localhost:8080/checkout/ABC-123
```

A successful response says `Checkout for ABC-123: in stock`. That checks the business path, not the tracing path. To check tracing, look for the three spans in the backend and verify that they share a trace ID. Check the parent IDs too: three spans that happen to appear close together are not evidence of propagation.

```mermaid
flowchart LR
    Caller["curl"]
    Checkout["Checkout"]
    Inventory["Inventory"]
    Receiver["OTLP receiver"]
    Caller -->|"GET checkout"| Checkout
    Checkout -->|"GET inventory with context"| Inventory
    Checkout -->|"Export completed spans"| Receiver
    Inventory -->|"Export completed span"| Receiver
```

1. **curl** sends `GET /checkout/ABC-123` to **Checkout** without trace context, so Checkout starts a trace.
2. **Checkout** sends `GET /inventory/ABC-123` to **Inventory** with context from the outgoing client span. Inventory uses that context to join the trace.
3. **Checkout** sends its completed client and server spans to the **OTLP receiver** through the export pipeline. It does not wait for the receiver to acknowledge the trace before returning the checkout response.
4. **Inventory** sends its completed server span to the same **OTLP receiver** independently. Export arrival order need not match the order in which the spans started.

For the main wiring mistake, consider a small Inventory client that calls `RestClient.create`. This class compiles and may pass a test that checks only the response body. It does not use Boot’s configured builder, so it bypasses the client observation setup used in the working example.

```java
package com.example.checkout;

import org.springframework.web.client.RestClient;

public class UnobservedInventoryClient {

    private final RestClient client;

    public UnobservedInventoryClient(String baseUrl) {
        this.client = RestClient.create(baseUrl); // Bypasses Boot's observed builder.
    }

    public String stock(String sku) {
        return client.get()
                .uri("/inventory/{sku}", sku)
                .retrieve()
                .body(String.class);
    }
}
```

With this client and no other instrumentation, Checkout can still have a server span, but it has no corresponding HTTP client span and does not send that span’s context to Inventory. Inventory can start a second trace. Fix the client construction as in `CheckoutController`; hard-coding a header or sending the Checkout server span ID yourself misses the outgoing operation and assigns the wrong parent.

**Key points**
- Build `RestClient` from the Boot-configured builder to observe calls and propagate context.
- Verify trace and parent IDs separately from the HTTP response.
- Use full sampling for this local check, not as an unexamined production default.

## Under the Hood

Start at `.body(String.class)` in the Checkout controller. The preceding `.get()`, `.uri(...)`, and `.retrieve()` calls describe what to send and how to handle the result. Reading the body needs a response, so it drives the actual exchange. To understand how that line produces a client span, first look at what Boot built before the request arrived.

At startup, Boot wires an `ObservationRegistry` and registers tracing observation handlers. It configures Spring MVC’s server observation filter, `ServerHttpObservationFilter`, and applies observation settings to the managed `RestClient.Builder`. The OpenTelemetry bridge connects tracing operations to the OpenTelemetry SDK. The SDK export pipeline processes finished spans separately from HTTP request handling. Startup builds this infrastructure; it does not create a Checkout span in advance.

At runtime, a servlet request ordinarily runs on a container-managed request thread. A *scope* is a bounded interval in which the tracing context is current for the executing code. Opening a scope lets nested instrumented operations find the current span without requiring every method in the controller to accept a span parameter. Closing the scope restores the previous context so a reused thread does not carry this request’s span into the next one.

```mermaid
sequenceDiagram
    box Checkout JVM
        participant CS as Checkout filter
        participant C as Checkout controller
        participant CC as RestClient
        participant CP as Checkout propagator
        participant CSP as Checkout span processor
    end
    box Inventory JVM
        participant HTTP as Inventory HTTP transport
        participant IS as Inventory filter
        participant IP as Inventory propagator
        participant ISP as Inventory span processor
    end
    CS->>CS: Begin inbound observation
    CS->>CP: Receiver handler checks incoming headers
    CS->>CS: Start root server span and open scope
    CS->>C: Invoke controller through servlet chain
    C->>CC: Call body(String.class)
    CC->>CC: Begin client observation and start child span
    CC->>CP: Sender handler injects client context
    CC->>CC: Open client scope
    CC->>HTTP: Send HTTP request with trace context
    HTTP->>IS: Dispatch servlet request
    IS->>IS: Begin inbound observation
    IS->>IP: Receiver handler extracts incoming context
    IS->>IS: Start server span and open scope
    IS->>IS: Invoke Inventory controller through servlet chain
    par Inventory observation completion
        IS->>IS: Close scope and stop observation
        IS->>ISP: SDK hands off ended Inventory span
    and HTTP response and Checkout completion
        HTTP-->>CC: HTTP response arrives
        CC->>CC: Decode body, close scope, and stop observation
        CC->>CSP: SDK hands off ended client span
        CC-->>C: Return decoded body
        C-->>CS: Return through servlet chain
        CS->>CS: Close scope and stop observation
        CS->>CSP: SDK hands off ended Checkout span
    end
```

1. **Checkout filter** starts the inbound observation. Its receiver handler finds no upstream context, so it creates a root server span. The filter opens the observation scope.
2. The filter invokes the controller through the servlet chain. The controller calls `.body(String.class)` on **RestClient** with the Checkout server span current.
3. **RestClient** starts the client observation. The sender handler creates a child span and uses the **Checkout propagator** to inject its context. RestClient opens the scope before executing the request.
4. The request crosses the HTTP boundary and is dispatched to **Inventory filter** on an Inventory request thread.
5. As the Inventory observation starts, its receiver handler uses the **Inventory propagator** to extract the remote parent and starts a new server span.
6. **Inventory filter** opens the observation scope and invokes the servlet chain. The Inventory controller runs with its own server span current.
7. As the Inventory servlet chain unwinds, the filter closes the scope and stops the observation. The tracing handler ends the span, and Inventory’s SDK hands it to the **Inventory span processor**.
8. The HTTP response reaches **RestClient** through the transport. Its delivery is not ordered by the Inventory span ending; the two branches show that neither event must happen first.
9. **RestClient** decodes the body, closes its scope, and stops the observation. The tracing handler ends the client span, and Checkout’s SDK hands it to the **Checkout span processor**.
10. **RestClient** returns the decoded body. Closing its scope has restored the Checkout server span as current for the controller.
11. As the Checkout servlet chain unwinds, its filter closes the scope and stops the outer observation. Checkout’s SDK hands the ended server span to the **Checkout span processor**. Neither service shares a processor or queue with the other.

Here is how Spring represents the operations. `ServerHttpObservationFilter` supplies a `ServerRequestObservationContext` for the inbound request. On the client side, Spring’s `DefaultRestClient` supplies a `ClientRequestObservationContext`. These are Micrometer observation contexts for the two HTTP boundaries. They give handlers access to the relevant request and response data; the client context exposes the outgoing carrier, and the server context exposes the incoming carrier. A *carrier* is the object from which propagation headers are read or to which they are written.

Micrometer Tracing’s `PropagatingSenderTracingObservationHandler` handles the client side, and `PropagatingReceiverTracingObservationHandler` handles the server side. The sender starts the client span from the current context and injects it before the request executes. The receiver extracts the incoming context and starts its server span with the extracted parent when there is one. Spring’s observation scope and the tracing bridge keep the appropriate context current while the exchange runs. No cross-process lookup is needed to decide parentage.

When the observation stops, the tracing handler ends the span. A recording span can contain start and end times, attributes such as the HTTP method, and error information when the instrumentation captures a failure. The OpenTelemetry SDK passes ended, sampled spans through its span-processing pipeline. With `BatchSpanProcessor`, a bounded in-memory queue separates request threads from a worker that invokes the exporter in batches. Batching avoids a network call per span. The price is delayed visibility and possible loss if the queue fills or the process dies before export completes.

The backend assembles the trace by trace ID and uses parent IDs to draw relationships. It can receive the Inventory span before either Checkout span, or it may never receive one of them. It does not need the root span to arrive first. Equally, it cannot recover a missing parent’s timing by looking at the child’s ID.

### See It Yourself

Attach a debugger to both JVMs. Set a breakpoint in `PropagatingSenderTracingObservationHandler.onStart` in Checkout and in `PropagatingReceiverTracingObservationHandler.onStart` in Inventory. Send the `curl` request and inspect the client request headers after the sender handler runs. At the receiver, inspect the incoming `traceparent`: its trace ID should match Checkout’s, and its parent field should be the sending client span’s ID. The server span Inventory creates should have a different span ID.

Then remove the breakpoints and send another request. Compare the three spans in the backend. The paused request is useful for checking identity and call order, but pauses distort its timings and can make the client time out. Use the uninterrupted request for duration comparisons.

**Key points**
- Boot wires observation handlers at startup; the handlers create spans per request.
- In-process scope supplies the local parent; HTTP propagation supplies the remote parent.
- Ending a recording span makes it available to local span processors; export and storage are separate steps.

## Keep Traces Useful Under Load

Traffic changes the cost of a tracing setting. In this example, one checkout commonly produces three application spans. If checkout starts calling two more services, the same request rate produces more spans. Add retries and it can produce more still, especially during the incident when you most want the trace data. Budget for the work needed to build span data, queue it, serialize it, send it, and store it.

A *head sampling* decision is made when a trace starts, before the root knows the outcome. In a parent-based setup, downstream services generally respect the propagated decision instead of choosing independently. This preserves coherent samples, but head sampling cannot preferentially keep slow requests it has not seen finish yet. For example, this Checkout configuration illustrates a 5% probability for new traces, not a recommendation for every workload:

```yaml
management:
  tracing:
    sampling:
      probability: 0.05 # Example production starting point, not a target.
```

If few requests hit a rare failing path, probability sampling can miss them all. *Tail sampling* makes a decision later using spans already received at a collector. It can keep traces with errors or high latency, but it needs enough spans to make the decision. It cannot bring back spans dropped by head sampling. It also needs memory, time to wait for later spans, and a way to route spans for the same trace to the same decision point. That is an operational cost, not just a different probability setting.

```mermaid
flowchart TD
    Root["Start new Checkout root"]
    Decide{"Head sampling decision"}
    Skip["Continue without span export"]
    Offer{"Queue has room for the newly ended span?"}
    Queue["Queue the span"]
    Send["Send an OTLP batch"]
    Drop["Span missing from backend"]
    Root --> Decide
    Decide -->|"Not sampled"| Skip
    Decide -->|"Sampled, as each span ends"| Offer
    Offer -->|"Yes"| Queue
    Offer -->|"No, discard the new span"| Drop
    Queue -->|"Worker drains queue"| Send
    Send -->|"Batch never delivered"| Drop
```

1. Checkout makes the **Head sampling decision** as it starts a new root, before the eventual latency or status is known.
2. On the **Continue without span export** path, the request still runs and trace context can still propagate with the sampled flag unset.
3. On the sampled path, the processor attempts to enqueue each span as it ends. If there is room, it queues the span.
4. The worker drains queued spans even when the queue is full. It can **Send an OTLP batch** without making the checkout thread wait for the export.
5. If the queue cannot accept a newly ended span, the processor discards that span. A **Span missing from backend** may mean a partial trace, not a missing HTTP request.
6. If a batch is never delivered, its spans can also be missing from the backend. Increasing the sampling rate will not repair an unreachable receiver.

Treat a broken trace as a diagnosis, not a single symptom with one cause. If the backend shows two separate roots for the same checkout flow, inspect whether `traceparent` was injected, preserved by intermediaries, and read by Inventory. If the trace ID and parent ID were correct on the wire but a span is missing, inspect sampling and export instead. Check that the receiver is reachable and accepting data; then look for exporter failures, collector drops, and backend ingestion failures before changing application logic.

Pay attention when the application crosses a thread boundary. The current context on a servlet thread is not automatically current in an arbitrary executor. The wrong way is to submit the raw task and assume the worker sees the request’s span. The right way, when explicitly managing an executor handoff, is to capture context on the submitting thread and wrap the task before submitting it.

```java
package com.example.checkout;

import java.util.concurrent.Executor;

import io.micrometer.context.ContextSnapshotFactory;

public class RequestWorkDispatcher {

    private final Executor executor;
    private final ContextSnapshotFactory snapshots;

    public RequestWorkDispatcher(Executor executor, ContextSnapshotFactory snapshots) {
        this.executor = executor;
        this.snapshots = snapshots;
    }

    public void submitWithoutContext(Runnable task) {
        executor.execute(task); // A different worker does not inherit this scope.
    }

    public void submitWithContext(Runnable task) {
        executor.execute(snapshots.captureAll().wrap(task)); // Capture before the handoff.
    }
}
```

Pass a `ContextSnapshotFactory` whose context registry has the accessors for the observation and tracing context you intend to carry. A snapshot can capture only context its accessors expose. An executor already configured to propagate that context does not need a second wrapper. Wrapping restores context for the duration of the task; it does not create a timed child operation by itself. For durable background work that may run much later, decide what relationship you want rather than treating the original request’s lifetime as the job’s lifetime.

Finally, choose what you record. A *span attribute* is a key-value field attached to a span. Attribute *cardinality* is the number of distinct values a key can have. A route template such as `/inventory/{sku}` is a stable way to group requests; the concrete path `/inventory/ABC-123` varies by item and might reveal business data. Do not add request bodies, credentials, or customer identifiers to spans for convenience. Review what the instrumentation already collects, including URLs and exception details, before exporting to a shared backend.

**Key points**
- Head sampling controls volume but cannot know the request’s eventual outcome.
- A partial trace can result from export loss even when the HTTP path worked.
- Capture context at executor submission unless the executor already propagates it.
- Prefer stable route names and review recorded data before export.

## What Distributed Tracing Is NOT

```mermaid
flowchart TD
    Question{"What do you need to know?"}
    Events["Exact events for one request"]
    Rates["How often latency is high"]
    Path["Where a request waited"]
    Logs["Correlated logs"]
    Metrics["Request metrics"]
    Traces["Distributed trace"]
    Question --> Events
    Question --> Rates
    Question --> Path
    Events --> Logs
    Rates --> Metrics
    Path --> Traces
```

1. **What do you need to know?** is the starting question. Pick the evidence that matches the decision you need to make.
2. For **Exact events for one request**, use **Correlated logs** to read what the application reported, such as the failure class from an inventory lookup.
3. For **How often latency is high**, use **Request metrics** to measure the population over a time window, not only the requests that appear in the trace viewer.
4. For **Where a request waited**, use a **Distributed trace** to follow its timed dependency calls and identify which boundary deserves a closer look.

### Not a Correlation ID

A correlation ID is a lookup key shared by records. A trace ID can serve that purpose in logs, but the ID alone does not say which operation called which, whether two calls overlapped, or when each finished. A parent ID and span timing provide that structure. Keep logs for event details that would make poor span attributes, and use the trace ID to move between the two.

### Not a Request Census

A trace viewer shows what was recorded, exported, kept, and indexed. It is not necessarily a list of all requests the service handled. Even at full sampling, a stalled exporter, a restart, or a collector limit can remove data. Use request metrics to establish how broad a latency or error problem is. Use individual traces to investigate plausible explanations rather than extrapolating from a handful of examples.

### Not Proof of Root Cause

A long client span tells you where the caller observed the delay. It does not divide that time among connection acquisition, network transfer, work on the server, and response handling. Clocks in different JVMs can also disagree: a child that appears to start before its parent may expose clock skew rather than impossible execution order. Compare durations measured within each process, then verify the suspected delay with the relevant connection, network, or server evidence.

**Key points**
- Logs answer what was reported; metrics answer how often; traces answer which timed operations were related.
- A slow span narrows the search but does not assign blame.
- Never treat the number of visible traces as a request total.

## Putting It All Together

Return to the original ticket. Start with evidence that slow checkouts occurred, then pick one trace from the affected period. Confirm that the spans describe the same HTTP attempt before comparing durations. A shorter Inventory span puts an upper bound on how much of the caller’s wait that measured server interval could explain. The duration difference is not network time or an exact measure of time outside the server interval: the spans need not fully overlap.

```mermaid
flowchart TD
    Slow["Slow Checkout trace"]
    Linked{"Inventory span linked?"}
    Verify["Check propagation and export"]
    Compare{"How do the durations compare?"}
    Inside["Investigate Inventory work"]
    Outside["Investigate client and path"]
    Longer["Check deadlines and span boundaries"]
    Slow --> Linked
    Linked -->|"No"| Verify
    Linked -->|"Yes"| Compare
    Compare -->|"Similar"| Inside
    Compare -->|"Inventory much shorter"| Outside
    Compare -->|"Inventory much longer"| Longer
```

1. Start with a **Slow Checkout trace** and look for its outgoing Inventory client span.
2. At **Inventory span linked?**, check that the Inventory server span shares the trace ID and names the client span as its parent.
3. If either span is missing or the link is wrong, **Check propagation and export** before interpreting timing.
4. If the link is correct, compare durations for that attempt without assuming the clocks are aligned or that one interval contains the other.
5. If the durations are similar, **Investigate Inventory work** as a lead, not as proof that its work accounts for the caller’s wait.
6. If Inventory’s duration is much shorter, **Investigate client and path**. Check connection waits, intermediaries, response handling, and work outside Inventory’s measured interval.
7. If Inventory’s duration is much longer, **Check deadlines and span boundaries**. Inventory may have continued working after Checkout stopped waiting.

In the ticket, Checkout’s client span was 1.8 seconds and Inventory’s server span was 80 milliseconds. That does not prove a particular network fault. It gives you an order of investigation: check caller-side waiting first, verify the path with independent evidence, and tune Inventory only if evidence points there. Run the same request after a fix and check both the trace shape and the request latency metrics. The trace shows whether the suspected wait moved; the metrics tell you whether the change helped across requests.

**Key points**
- Establish trace continuity before comparing durations across services.
- Use the boundary between client and server measurements to choose your next check.
- Confirm the fix with both representative traces and request metrics.
