# OpenTelemetry with Java

A customer asks why `GET /quotes/42` took 1.8 seconds. The quote service logs that it called the inventory service, and inventory logs that it answered. Neither log tells you which inventory call belonged to that request or how much of the 1.8 seconds it accounted for.

You add a Java agent, a library that starts with the JVM and can modify classes as they load. It records timed operations called *spans* for supported libraries. An inbound HTTP request gets a server span, and an outbound request gets a client span. Together with the inventory server span, those records form a *trace*: the work recorded for one request across process boundaries.

That trace narrows the search. The quote service spent most of its time waiting for inventory. But the inventory server span still shows one large interval, so you add a span around its stock lookup. You can now tell whether to investigate the lookup or the code that runs before it.

The same setup must survive a busy afternoon and an unavailable telemetry receiver. A trace you cannot afford to record for every request, or an exporter that fills memory while the receiver is down, changes how you run the service. You need to understand where recording starts, when a span becomes eligible to leave the JVM, and what can disappear along the way.

**OpenTelemetry is a set of APIs, instrumentation, and protocols for recording what software does and sending those observations to systems that store or analyze them.**

## Start at the Service Boundary

The quote service calls inventory over HTTP. For this lesson, the Java agent owns automatic HTTP instrumentation. *Instrumentation* is code that observes an operation; *automatic instrumentation* adds that observation without requiring you to create the HTTP spans yourself. You add one manual span because a business operation such as `inventory.lookup` has a meaning the HTTP libraries cannot infer.

A span has a name, start and end times, a *trace ID* shared by the trace, and a *span ID* that identifies this operation within it. A child span also carries its parent's span ID. When quote sends its request to inventory, it propagates the trace ID and its client span ID in the W3C `traceparent` HTTP header. *Propagation* transfers identifiers and trace flags, not the completed spans. Each process records and exports its own spans separately.

```mermaid
flowchart LR
    Caller["Caller"] --> Quote["Quote server"]
    Quote --> Client["Quote HTTP client"]
    Client -->|"traceparent"| Inventory["Inventory server"]
    Inventory --> Lookup["Inventory lookup"]
```
1. **Caller** sends `GET /quotes/42`. Assume it sends no trace headers, so **Quote server** starts a new trace and records the first span.
2. **Quote server** calls **Quote HTTP client**. The client span is a child of the server span, so you can distinguish the total request from the time the HTTP client spent on the dependency.
3. **Quote HTTP client** sends `traceparent` to **Inventory server**. The inventory process uses the received client span as the remote parent of its server span, rather than starting an unrelated trace.
4. **Inventory server** calls **Inventory lookup**. The manual span measures stock lookup separately from the rest of the inventory request.

The quote client span and the inventory server span describe different sides of the same exchange. Do not add their durations: the client span can include the time covered by the server span. A long client span with a short server span tells you that the server's recorded work does not explain the whole wait. It does not, by itself, distinguish connection acquisition, transport, or time before the server began recording.

Start with that boundary before adding more spans. A span costs CPU and memory to create and finish, and recorded data costs bandwidth and storage to move and retain. Timing every getter adds detail without telling you which team should investigate a slow request. Timing a stock lookup gives you a named operation with a useful boundary, even if its implementation changes later.

**Key points**
- Use automatic spans for supported transport boundaries and manual spans for named work the libraries cannot recognize.
- Propagation links processes; exporting moves their recorded spans to a receiver.
- Compare durations on the trace timeline instead of adding overlapping spans.

## Run Two Java Services

Put the quote and inventory applications in separate Spring Boot modules so each produces its own executable JAR. Both use `spring-boot-starter-webmvc`; the quote module also uses `spring-boot-starter-restclient`. Add `io.opentelemetry:opentelemetry-api` to the inventory module using the OpenTelemetry version managed by Spring Boot. The API is what the application compiles against. The agent provides the implementation at runtime, so neither module needs to build a second OpenTelemetry SDK for this example. The *SDK* is the implementation that decides what to record and how to send it.

The quote service creates its client with Boot's injected `RestClient.Builder`. The response is kept deliberately simple so the lesson can follow one call without also introducing a shared response model.

```java
package com.example.quote;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;

@SpringBootApplication
public class QuoteApplication {
    public static void main(String[] args) {
        SpringApplication.run(QuoteApplication.class, args);
    }
}

@RestController
class QuoteController {
    private final RestClient inventoryClient;

    QuoteController(
            RestClient.Builder builder,
            @Value("${inventory.base-url}") String inventoryBaseUrl
    ) {
        this.inventoryClient = builder.baseUrl(inventoryBaseUrl).build();
    }

    @GetMapping(value = "/quotes/{sku}", produces = MediaType.TEXT_PLAIN_VALUE)
    String quote(@PathVariable("sku") String sku) {
        String stock = inventoryClient.get()
                .uri("/inventory/{sku}", sku)
                .retrieve()
                .body(String.class);
        return "sku=%s available=%s".formatted(sku, stock);
    }
}
```

Set the quote module's `application.yml` to point to the local inventory process:

```yaml
server:
  port: 8080
inventory:
  base-url: http://localhost:8081
```

Inventory's public application class belongs in `InventoryApplication.java`. Its `StockLookup` uses an in-memory map to make the example runnable without a database. The point of the span is to name the lookup, not to claim this implementation is slow. To represent failure, it records an exception and marks the span with error status before rethrowing it; the caller still gets the same Java exception it would have received without tracing.

```java
package com.example.inventory;

import java.util.Map;

import io.opentelemetry.api.GlobalOpenTelemetry;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.api.trace.Tracer;
import io.opentelemetry.context.Scope;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Service;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class InventoryApplication {
    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }
}

@RestController
class InventoryController {
    private final StockLookup stockLookup;

    InventoryController(StockLookup stockLookup) {
        this.stockLookup = stockLookup;
    }

    @GetMapping(value = "/inventory/{sku}", produces = MediaType.TEXT_PLAIN_VALUE)
    String inventory(@PathVariable("sku") String sku) {
        return Integer.toString(stockLookup.available(sku));
    }
}

@Service
class StockLookup {
    private final Tracer tracer =
            GlobalOpenTelemetry.getTracer("com.example.inventory");
    private final Map<String, Integer> stock = Map.of("42", 7);

    int available(String sku) {
        Span span = tracer.spanBuilder("inventory.lookup").startSpan();
        try (Scope scope = span.makeCurrent()) { // Nested calls use this span as parent.
            return stock.getOrDefault(sku, 0);
        } catch (RuntimeException failure) {
            span.recordException(failure);
            span.setStatus(StatusCode.ERROR);
            throw failure;
        } finally {
            span.end(); // Closing the scope does not end the span.
        }
    }
}
```

A `Tracer` creates spans for a named instrumentation scope, here `com.example.inventory`. This scope name identifies the code producing the spans; it is not the service name shown in a trace viewer. A separate `Scope` object controls how long a span is *current*: visible as the default parent for work on this execution path. Starting the span, making it current, and ending it are separate actions.

Set the inventory module's `application.yml` to:

```yaml
server:
  port: 8081
```

Use an OpenTelemetry Collector as the local receiver. The Collector is a separate process that accepts, processes, and forwards telemetry. *OTLP*, the OpenTelemetry Protocol, is the wire format and transport convention the agent and Collector use here. This `otel-collector.yml` receives OTLP over HTTP and writes diagnostic summaries; it does not store traces or provide a query interface.

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
exporters:
  debug:
    verbosity: basic
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [debug]
```

Set `OTELCOL_IMAGE` to your approved, pinned Collector image. With the built JARs and `opentelemetry-javaagent.jar` in your working directory, start the Collector and run these blocks in separate terminals as needed. The Docker port binding is limited to the local machine.

```bash
docker run --rm --name trace-collector \
  -p 127.0.0.1:4318:4318 \
  -v "$PWD/otel-collector.yml:/etc/otelcol/config.yaml:ro" \
  "$OTELCOL_IMAGE" --config=/etc/otelcol/config.yaml
```

```bash
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
export OTEL_PROPAGATORS=tracecontext
export OTEL_TRACES_SAMPLER=always_on
export OTEL_METRICS_EXPORTER=none
export OTEL_LOGS_EXPORTER=none

OTEL_SERVICE_NAME=inventory-service \
  java -javaagent:opentelemetry-javaagent.jar -jar inventory.jar
```

Run the same exports in the other terminal, then start the quote application with a different service name:

```bash
OTEL_SERVICE_NAME=quote-service \
  java -javaagent:opentelemetry-javaagent.jar -jar quote.jar
```

```mermaid
flowchart LR
    Quote["Quote JVM"] -->|"OTLP over HTTP"| Collector["Collector"]
    Inventory["Inventory JVM"] -->|"OTLP over HTTP"| Collector
    Collector --> Debug["Debug exporter"]
```
1. **Quote JVM** serves port `8080` and sends completed spans to **Collector**. That destination is independent of the inventory URL used for application traffic.
2. **Inventory JVM** serves port `8081` and sends its spans to the same **Collector**. A distinct service name lets you identify their source even when both JVMs run on one machine.
3. **Collector** hands received spans to **Debug exporter**, which writes diagnostic information to its process logs. This confirms receipt without introducing a storage system.

Once both apps are ready, run `curl -fsS http://localhost:8080/quotes/42`. The response body is `sku=42 available=7`. The Collector can report spans after the response has already returned because the agent batches export work. A *batch* groups multiple spans into an export request instead of sending each span individually.

**Key points**
- Keep one owner for the tracing SDK and automatic instrumentation; this example uses the agent.
- Use distinct service names even when the applications share a machine and Collector.
- The Collector's debug exporter is a local inspection tool, not trace storage.

## Under the Hood

There are two timelines: JVM startup, when tracing machinery is installed, and request handling, when that machinery records a specific operation. Keeping them separate helps you debug the right problem. A missing agent is a startup problem. A lookup span with no parent while HTTP spans are present is usually a request-context problem.

At startup, `-javaagent` tells the JVM to load the agent and call its `premain` entry point before application `main`. The JVM supplies a `java.lang.instrument.Instrumentation` instance. The agent installs class-file transformations: as matching classes load, the instrumentation can add calls at supported library boundaries. The JVM does not scan your controllers and invent business spans. The manual `spanBuilder("inventory.lookup")` line is still what defines that operation.

The agent configures the tracing SDK at startup. A `Resource` describes the emitting application, including `service.name`. The `SdkTracerProvider` supplies SDK tracers and holds tracing configuration, including the sampler and span processors. A *sampler* decides which operations should be recorded and marked for export. A *span processor* receives span lifecycle notifications. Here the relevant processor is `BatchSpanProcessor`, and an OTLP HTTP exporter sends its batches to the configured endpoint. No request has been recorded merely because these objects exist.

At request time, OpenTelemetry uses a `Context`, an immutable container for values associated with an execution path. A `SpanContext` is different: it carries a span’s trace ID, span ID, trace flags, and trace state. Its `isRemote()` flag is true on the extracted quote client context and false on the newly created inventory server span’s own context, even though that span has a remote parent. A `Context` can hold a `Span` from which you obtain its `SpanContext`; making the `Span` current puts it in the context used by subsequent operations. With default thread-local context storage, current context is local to the executing thread, not shared across all requests in the JVM.

```mermaid
sequenceDiagram
    participant Http as Inventory HTTP
    participant Lookup as Stock lookup
    participant Ctx as Context and propagation APIs
    participant SDK as Trace SDK
    participant Batch as Batch processor
    participant Recv as Collector
    Http->>Ctx: Extract remote parent from traceparent
    Http->>SDK: Start server span with extracted parent
    Http->>Ctx: Make server span current
    Http->>Lookup: Call through the application handler
    Lookup->>SDK: Start child span
    Lookup->>Ctx: Make child span current
    Lookup->>Ctx: Close child scope and restore server context
    Lookup->>SDK: End child span
    SDK->>Batch: onEnd(child)
    Lookup-->>Http: Return stock count
    Note over Http,Ctx: HTTP instrumentation closes its scope separately from span completion
    Http->>SDK: End server span
    SDK->>Batch: onEnd(server)
    Note over Batch,Recv: Export runs independently of request handling
    Batch->>Recv: Export queued spans via OTLP exporter
```
1. **Inventory HTTP** uses the configured propagator to extract the remote parent from `traceparent`. The HTTP instrumentation uses that context when starting the server span, so the new span continues the existing trace.
2. **Inventory HTTP** makes its server span current around the application handler, which invokes **Stock lookup**. This makes the server span available as the default parent without adding a parameter to the business method.
3. **Stock lookup** calls `startSpan()` on a `SpanBuilder` from **Trace SDK**. Without an explicit parent or `setNoParent()`, the builder uses the current context. The resulting child has the same trace ID and its own span ID. `makeCurrent()` attaches the child context and returns a `Scope` that can restore the previous context.
4. **Stock lookup** closes the child scope, restoring the server span as current, and then calls `end()`. Ending the child fixes its end time and makes its recorded data available to span processing.
5. **Trace SDK** notifies **Batch processor** on the thread ending the child. For a sampled span, the processor offers it to a bounded queue so network delivery need not run inline with the lookup.
6. **Stock lookup** returns the stock count to **Inventory HTTP**. It does not wait for a network acknowledgment from the Collector.
7. **Inventory HTTP** instrumentation restores the prior context by closing its server scope. It separately ends the server span as the HTTP operation completes; ending the span does not close the scope.
8. **Trace SDK** offers the ended server span to **Batch processor** as well. A parent need not end before its child, and the two need not be exported together.
9. On its worker thread, **Batch processor** drains queued spans into groups on its schedule or when a batch fills. It passes them to the `SpanExporter`, which encodes them for OTLP over HTTP and sends them to **Collector**. The quote JVM has its own queue, so the Collector can receive inventory spans before quote's parent spans.

The quote client does the reverse of extraction. A `TextMapPropagator` uses a transport-specific setter to inject context into outgoing headers; the receiving instrumentation uses a getter to extract it. Here the configured trace-context propagator uses the W3C trace context format. The quote client span must already have an identity when that header is written. It does not need to have ended, and nothing needs to have been exported for inventory to continue the trace.

The SDK's head sampling happens at span creation, not when the Collector first sees a span. In the local run, `always_on` records and samples all spans. With a sampler that drops a span, that span can still supply a valid trace context for propagation without producing a recorded span for export. A trace ID in a header is therefore not evidence that a corresponding trace is stored somewhere.

If the process is about to stop, buffered spans have not necessarily left it. The SDK can flush a batch and shut down its processors during an orderly shutdown; an abrupt process kill gives that work no chance to finish. A response sent to the customer and a trace accepted by a receiver are two different events.

### See It Yourself

Set the Collector's debug exporter to `verbosity: detailed` in the local configuration, restart the Collector, and send one quote request. Follow its logs with:

```bash
curl -fsS http://localhost:8080/quotes/42
docker logs -f trace-collector
```

Find `inventory.lookup`. Verify that it has the same trace ID as the inventory server span and that its parent span ID equals the inventory server span’s own span ID. Then compare the inventory server span's parent ID with the quote client span's ID. Do not look for adjacency in the logs; match identifiers.

To see the context on the request thread, put a breakpoint in `StockLookup.available` before `startSpan()` and inspect `Span.current().getSpanContext()`. Step into the `try` body past `makeCurrent()` and inspect it again. The trace ID should stay the same and the span ID should change. Turn detailed printing back off after the exercise.

**Key points**
- Startup installs the instrumentation and configures the SDK; requests create and populate individual spans.
- Starting, attaching, restoring, and ending a span are distinct operations.
- Propagation runs on the request path; the batch worker handles network export.
- Match trace IDs and parent span IDs to verify the call tree, not the order of log lines.

## Keep It Useful Under Load

The demo deliberately samples every request. At production traffic levels, count both requests and operations per request: one new downstream call per quote can increase span volume even when quote traffic is unchanged. *Head sampling* decides when the trace starts. A parent-based sampler follows the decision of an existing parent and delegates to a root sampler when no parent exists. That keeps independently deployed services from each flipping a new coin for every hop.

```mermaid
flowchart TD
    Start["Start span"] --> Parent{"Valid parent?"}
    Parent -->|"Yes"| Follow["Follow parent decision"]
    Parent -->|"No"| Choose["Use root sampler"]
    Follow --> Sampled{"Sampled?"}
    Choose --> Sampled
    Sampled -->|"Yes"| Queue["Offer on span end"]
    Sampled -->|"No"| Skip["No span export"]
```
1. **Start span** runs when a request begins or the application starts a child operation, before its final latency and outcome are known.
2. **Valid parent?** checks whether the operation already belongs to a trace with a valid parent context.
3. On **Yes**, **Follow parent decision** uses the sampled flag of the parent under the standard parent-based configuration. Services can carry the same decision across an HTTP hop.
4. On **No**, **Use root sampler** selects the decision for a new trace. The root sampler in the configuration below makes a trace-ID-based ratio decision.
5. **Sampled?** is the result of the parent or root decision. On **Yes**, **Offer on span end** hands the completed span to the batch processor, subject to queue capacity.
6. On **No**, **No span export** means there is no recorded span to send for this operation under this configuration. The service still does its application work and can propagate identifiers.

```bash
# Replace always_on with a parent-based policy and a 10% root ratio.
export OTEL_TRACES_SAMPLER=parentbased_traceidratio
export OTEL_TRACES_SAMPLER_ARG=0.10
```

The 10% value is an example, not a sizing recommendation. A ratio does not guarantee a fixed count in every minute, and head sampling cannot promise to keep the requests that will become slow or fail. *Tail sampling* means deciding after observing spans from a trace, typically in a Collector pipeline. That can keep traces with errors or high latency, but it requires holding spans while making decisions and routing spans from the same trace to the same decision point. A tail sampler cannot recover spans a head sampler never recorded or sent.

### Bound the Cost of Failure

The batch queue protects the data path by bounding how much completed-span work waits in the JVM. If the receiver is slow or unreachable and spans arrive faster than the worker can export them, the queue can fill and spans can be dropped. Raising its limit only buys time. It also raises the amount of span data the process can retain while it waits.

Set a budget for export attempts and choose explicit queue and batch limits when you need to control them. These are illustrative starting values, not limits validated for your workload:

```bash
export OTEL_BSP_MAX_QUEUE_SIZE=2048
export OTEL_BSP_MAX_EXPORT_BATCH_SIZE=512
export OTEL_EXPORTER_OTLP_TIMEOUT=3000
```

The first two values count spans; `OTEL_EXPORTER_OTLP_TIMEOUT` is in milliseconds. Test receiver failure under representative traffic. Verify the application still meets its latency target, the agent reports export problems, and spans arrive again when the receiver recovers. Observe the Collector independently: a healthy HTTP endpoint in the application does not establish telemetry delivery, and an accepted export does not establish storage in your trace backend.

### Give Spans Stable Names

An *attribute* is a typed key-value field attached to a span. *Cardinality* is the number of distinct values a field can take. A span name that includes the SKU creates a different operation name for every SKU, defeating grouping by operation. Putting a raw SKU in an attribute instead keeps the name stable, but does not remove the volume or disclosure cost of that attribute. Start with a stable name and only add fields that answer a defined question.

```java
package com.example.inventory;

import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.Tracer;

public final class LookupNaming {
    private LookupNaming() {
    }

    public static Span unstable(Tracer tracer, String sku) {
        return tracer.spanBuilder("inventory.lookup." + sku).startSpan(); // One name per SKU.
    }

    public static Span stable(Tracer tracer) {
        return tracer.spanBuilder("inventory.lookup").startSpan(); // One searchable operation.
    }
}
```

These methods return started spans; the caller still owns scope and lifetime, as in `StockLookup`. Review what automatic instrumentation records too. Do not turn on blanket capture of headers or request bodies to solve a tracing gap. A captured authorization header or customer value can leave the service and be retained in a backend that has a different access and retention policy.

**Key points**
- Head sampling controls volume before outcomes are known; tail sampling spends resources to make a later decision.
- Export is bounded and lossy under pressure; test the failure path separately from service availability.
- Use stable names and explicitly reviewed attributes.

## What OpenTelemetry Is NOT

```mermaid
flowchart LR
    API["App instrumentation"] --> Agent["Agent and SDK"]
    Agent --> Collector["Collector pipeline"]
    Collector --> Store["Trace backend"]
    Worker["Executor task"] -->|"Needs context at submission"| API
```
1. **App instrumentation** describes observed work. It hands that data to **Agent and SDK** through the API when tracing is configured; it is not itself a storage system.
2. **Agent and SDK** send exported span data to **Collector pipeline**, outside the business call path in this setup.
3. **Collector pipeline** can forward the data to a **Trace backend** that stores and queries it. This lesson's local debug setup stops at the Collector instead.
4. **Executor task** invokes **App instrumentation** on another thread. To keep the same trace, supported instrumentation or application code must capture the submitting thread's context and attach it where the work runs.

### Not a Trace Database

The API gives application code a way to describe operations. The SDK records or drops them, and the Collector moves and can process them. Nothing about starting a span provides retention, access control, or trace search. You need a backend for those jobs. Choose its retention and access policy deliberately, and do not ship detailed Collector output into production as a substitute for a trace store.

### Not Automatic Across Every Thread Boundary

A thread pool reuses workers across requests. If your instrumentation does not cover a handoff, the worker does not inherit the submitting thread's current context merely because it runs a lambda created there. Some executor boundaries are already instrumented by the agent; test your actual path before adding a wrapper. For a handoff you own that lacks propagation, capture context at submission, not inside the task after it's already on the worker.

```java
package com.example.inventory;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;

import io.opentelemetry.context.Context;

public final class LookupTasks {
    private final Executor executor;
    private final StockLookup stockLookup;

    public LookupTasks(Executor executor, StockLookup stockLookup) {
        this.executor = executor;
        this.stockLookup = stockLookup;
    }

    public CompletableFuture<Integer> withoutPropagation(String sku) {
        return CompletableFuture.supplyAsync(
                () -> stockLookup.available(sku), executor); // No explicit handoff.
    }

    public CompletableFuture<Integer> withPropagation(String sku) {
        Context caller = Context.current(); // Capture on the submitting thread.
        return CompletableFuture.supplyAsync(
                () -> stockLookup.available(sku), caller.wrap(executor));
    }
}
```

For an uninstrumented executor that runs tasks on a different thread, the first method can produce a detached lookup span. The second wraps execution so that the captured context is current during the task and the worker's previous context is restored afterward. Without restoration, a later task on the same worker could see a parent from the wrong request. Propagation also does not keep the parent span open: if the request returns before the task ends, the child can finish later. That's a real property of the work, not a reason to falsify either span's lifetime.

### Not a Complete Record of Requests

A trace is a set of observed operations subject to sampling, queue capacity, transport, and storage. A missing child could mean that no lookup happened, that the boundary was not instrumented, or that a completed span was dropped. A sampled trace can explain a request you find; a search that finds no trace does not prove that no request happened. Use request counts and error rates for aggregate questions, and use traces to explain individual examples.

**Key points**
- The SDK, Collector, and trace backend have separate jobs.
- At uninstrumented thread handoffs, capture at submission and restore after execution.
- Missing spans are not proof that the application skipped the corresponding work.

## Putting It All Together

Start with a local request where you know the exact expected parent chain. Then run the same check through the proxy or gateway that traffic uses in deployment. A *gateway* is an intermediary that accepts and forwards requests. If the servers show different trace IDs only when the gateway is present, inspect whether the propagation header crosses that boundary before touching the manual span.

```mermaid
flowchart TD
    Req["Send quote request"] --> Trace{"One linked trace?"}
    Trace -->|"No"| Boundary["Check HTTP propagation"]
    Trace -->|"Yes"| Child{"Lookup child present?"}
    Child -->|"No"| Manual["Check current context and span end"]
    Child -->|"Yes"| Failure["Stop Collector and test service"]
```
1. **Send quote request** runs a known SKU through quote and inventory. Confirm the application response independently of the trace.
2. **One linked trace?** compares the quote and inventory trace IDs and verifies the parent of the inventory server span. Equal IDs alone do not verify that the client-to-server link is correct.
3. On **No**, **Check HTTP propagation** confirms the quote client is instrumented and that `traceparent` arrives at inventory. Also verify both processes launched with the agent.
4. On **Yes**, **Lookup child present?** checks that `inventory.lookup` has the inventory server span as its parent.
5. On **No**, **Check current context and span end** verifies the parent on the executing thread, then checks that the manual span is ended. If local results work but production results are incomplete, inspect sampling and export health as well.
6. On **Yes**, **Stop Collector and test service** exercises the failure mode that a happy-path trace cannot show. Check application responses while export is unavailable, then confirm that new spans arrive after recovery. Do not require every buffered span to survive.

For a local interruption exercise, stop the receiver while the two JVMs remain running, send the same application request, then restart the receiver with the previous Docker command. The response should still succeed. This tests separation of service and export; one request is not a queue-saturation test.

```bash
docker stop trace-collector
curl -fsS --max-time 5 http://localhost:8080/quotes/42
```

For the original 1.8-second complaint, open one complete trace and read it from the quote server span inward. If the quote client accounts for most of the request and `inventory.lookup` accounts for most of the inventory server span, start with the lookup. If the time is outside lookup, do not optimize it just because it has the clearest name. Add another span only when it would distinguish two plausible explanations for the wait.

**Key points**
- Verify the parent chain with one known request before tuning volume.
- Test missing propagation and unavailable export as distinct failure modes.
- Add spans where their timings can change the next production decision.
