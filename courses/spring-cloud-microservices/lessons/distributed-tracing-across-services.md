# Distributed Tracing Across Services

A checkout request takes 480 ms. The `checkout` service spends 390 ms waiting for `inventory`, but the `inventory` team sees a successful response and no errors. Both teams have logs. Neither can tell which inventory request belongs to this checkout.

Adding timestamps to both logs helps you narrow the search. It does not tell you whether two entries describe the same request, especially when hundreds of requests overlap. Giving both entries the same identifier solves that part, but still does not show which operation called which or how long each one took.

Now give the request a trace ID, a shared identifier for its path across services. Record each timed operation as a span, and give each span its own ID and, when applicable, a parent span ID. The checkout team's outbound call and the inventory team's inbound request can now appear next to each other in a trace viewer.

That view gives you a better question. If checkout waited 390 ms but inventory's server span lasted only 85 ms, where did the rest of the time go? The trace points you toward the boundary between the services without pretending it already knows the answer.

**Distributed tracing records timed operations as linked spans so you can follow the work caused by one request across service boundaries.**

## What a Trace Shows

A span represents one operation with a start time, a duration, and attributes: named values such as the HTTP method or route. A child span points to the operation that caused it. The root span has no parent within the trace and usually represents the first instrumented operation. Instrumentation is the code that observes an operation and records information about it.

```mermaid
flowchart TD
    Checkout["Checkout server"]
    Call["Inventory HTTP client"]
    Inventory["Inventory server"]
    Quote["Stock quote"]
    Checkout --> Call
    Call --> Inventory
    Inventory --> Quote
```
1. **Checkout server** records the incoming checkout request. In this example, it starts the trace because the caller did not send a trace context.
2. **Inventory HTTP client** records checkout's outbound HTTP call. It is a child of **Checkout server**, even though both run inside the same service.
3. **Inventory server** records the receipt and handling of that call. Its parent is **Inventory HTTP client**, not **Checkout server**. That link crosses the network.
4. **Stock quote** records a step inside **Inventory server**. It adds detail about what inventory did without requiring a separate network call.

Trace context is the small set of identifiers and flags needed to continue a trace elsewhere. Propagation moves that context across a boundary. For HTTP, the W3C Trace Context format uses a `traceparent` header. Here is an illustrative request header:

```http
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
```

Read it from left to right: format version `00`, a 32-character hexadecimal trace ID, a 16-character hexadecimal parent span ID, and trace flags `01`. The last byte has the sampled bit set, communicating a sampling indication to the receiver. It does not prove that the sender recorded or exported a span. The parent span ID names the span sending the request. The receiver creates a new span ID rather than reusing the one in the header.

The client and server spans measure from different places. A client span can include time spent acquiring a connection, writing a request, and waiting for a response. A server span measures the part covered by server instrumentation. Subtracting the server duration from the client duration gives you a gap to investigate, not a network latency measurement. The exact boundaries depend on what the instrumentation times, and clocks on different hosts can disagree about when work occurred.

**Key points**
- The trace ID answers “Which request?”; the parent span ID answers “Which operation caused this?”
- The sending span's ID becomes the receiving span's parent ID, not its own ID.
- Client and server spans measure different intervals; the difference does not identify a cause.

## Trace Two Java Services

Build two Spring Boot applications. `checkout` exposes `GET /checkouts/{sku}` on port `8080`; it calls `inventory` at `GET /inventory/{sku}` on port `8081`. The example uses fixed stock so you can focus on one HTTP boundary without introducing discovery or persistence.

Spring's HTTP instrumentation uses Micrometer Observation, an API for describing the start, completion, and outcome of an operation. Micrometer Tracing turns those observations into spans. A tracing bridge connects Micrometer Tracing to a tracing implementation; this example uses OpenTelemetry. An exporter sends completed spans to a separate process. Here, the exporter uses OTLP, the OpenTelemetry Protocol.

```mermaid
flowchart LR
    Caller["Caller"]
    Checkout["Checkout"]
    Inventory["Inventory"]
    Receiver["OTLP receiver"]
    Caller --> Checkout
    Checkout --> Inventory
    Checkout --> Receiver
    Inventory --> Receiver
```
1. **Caller** makes an ordinary HTTP request to **Checkout**. It does not need tracing libraries for checkout to start a trace.
2. **Checkout** calls **Inventory** over HTTP using a configured `RestClient`. The request carries the trace context.
3. **Checkout** sends its finished spans to the **OTLP receiver** through the exporter. This is separate from the checkout response.
4. **Inventory** sends its finished server and stock quote spans to the same **OTLP receiver**. The receiver can receive the two services' spans in either order.

With `spring-boot-starter-parent` set to `4.2.0`, use the following Maven dependencies in checkout. Use the same list in inventory, but omit `spring-boot-starter-restclient`. The OpenTelemetry starter provides the tracing integration and OTLP export support.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-actuator</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-opentelemetry</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-restclient</artifactId>
    </dependency>
</dependencies>
```

In checkout, put these types in `CheckoutApplication.java`. Use the injected `RestClient.Builder`. Spring Boot configures it with the observation registry that holds the tracing handlers. Constructing a client separately does not automatically inherit that configuration.

```java
package com.example.checkout;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;

@SpringBootApplication
public class CheckoutApplication {

    public static void main(String[] args) {
        SpringApplication.run(CheckoutApplication.class, args);
    }

    @Bean
    RestClient inventoryClient(
            RestClient.Builder builder,
            @Value("${inventory.base-url}") String baseUrl) {
        return builder.baseUrl(baseUrl).build(); // Keep Boot's observation setup.
    }
}

@RestController
class CheckoutController {

    private final RestClient inventoryClient;

    CheckoutController(RestClient inventoryClient) {
        this.inventoryClient = inventoryClient;
    }

    @GetMapping("/checkouts/{sku}")
    CheckoutDecision checkout(@PathVariable("sku") String sku) {
        StockReply stock = inventoryClient.get()
                .uri("/inventory/{sku}", sku)
                .retrieve()
                .body(StockReply.class);

        if (stock == null) {
            throw new IllegalStateException("Inventory returned an empty body");
        }
        return new CheckoutDecision(sku, stock.available() > 0);
    }

    public record StockReply(String sku, int available) {}
    public record CheckoutDecision(String sku, boolean canCheckout) {}
}
```

In inventory, put these types in `InventoryApplication.java`. The server request already has a span. Add a child observation for `inventory.quote` to show how to time a business step when HTTP instrumentation alone is not enough. In a real service, add this observation if the quote operation is worth distinguishing from request handling, not merely because there is a method to wrap.

```java
package com.example.inventory;

import io.micrometer.observation.Observation;
import io.micrometer.observation.ObservationRegistry;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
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

    private final StockQuotes stockQuotes;

    InventoryController(StockQuotes stockQuotes) {
        this.stockQuotes = stockQuotes;
    }

    @GetMapping("/inventory/{sku}")
    StockReply inventory(@PathVariable("sku") String sku) {
        return stockQuotes.quote(sku);
    }

    public record StockReply(String sku, int available) {}
}

@Service
class StockQuotes {

    private final ObservationRegistry observations;

    StockQuotes(ObservationRegistry observations) {
        this.observations = observations;
    }

    InventoryController.StockReply quote(String sku) {
        return Observation.createNotStarted("inventory.quote", observations)
                .lowCardinalityKeyValue("operation", "availability")
                .observe(() -> new InventoryController.StockReply(
                        sku, "SKU-42".equals(sku) ? 12 : 0));
    }
}
```

Cardinality is the number of distinct values a field can take. An operation name such as `availability` has a small, predictable set of values. A SKU can have many values. Use a stable observation name and do not put the SKU into a low-cardinality key: observation data can also feed metrics, where each combination of label values can produce a separate time series.

Use this `application.yml` in checkout. Sampling decides which traces to record for export. Set the probability to `1.0` to record all new traces in this local exercise; do not carry that choice into production by default.

```yaml
spring:
  application:
    name: checkout
server:
  port: 8080
inventory:
  base-url: http://localhost:8081
management:
  tracing:
    sampling:
      probability: 1.0
  opentelemetry:
    tracing:
      export:
        otlp:
          endpoint: http://localhost:4318/v1/traces
```

Use the same `management` subtree in inventory's `application.yml`, set `spring.application.name` to `inventory`, set `server.port` to `8081`, and omit `inventory.base-url`. Point the export endpoint at a local OTLP HTTP receiver. For example, if you have the OpenTelemetry Collector binary `otelcol`, this `otel-collector.yml` prints the spans it receives without requiring a trace viewer.

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 127.0.0.1:4318
exporters:
  debug:
    verbosity: detailed
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [debug]
```

Start the receiver with `otelcol --config=otel-collector.yml`. Run `mvn spring-boot:run` from each application's directory in separate terminals, then send the request:

```bash
curl --fail --silent --show-error http://localhost:8080/checkouts/SKU-42
```

The response is `{"sku":"SKU-42","canCheckout":true}`. The span records may appear later or in a different order. Group them by trace ID and use their parent span IDs to reconstruct the tree; collector print order is not execution order.

**Key points**
- Build `RestClient` from Boot's injected builder to keep HTTP observation and propagation.
- Add custom observations for meaningful operations the automatic instrumentation cannot distinguish.
- A successful HTTP response and a successful export are separate outcomes.

## Under the Hood

At startup, Spring Boot configures an `ObservationRegistry`, which holds the handlers that react to an observation's lifecycle. It configures tracing with the OpenTelemetry bridge and applies the registry to the injected `RestClient.Builder`. For servlet requests, `ServerHttpObservationFilter` wraps request handling in an observation. At this point, the instrumentation is ready, but there are no spans for a request that has not arrived.

```mermaid
sequenceDiagram
    participant Caller as Caller
    participant Checkout as Checkout
    participant Client as RestClient
    participant Inventory as Inventory
    participant CheckoutQueue as Checkout export queue
    participant InventoryQueue as Inventory export queue
    Caller->>Checkout: GET checkout
    Checkout->>Checkout: Start server span
    Checkout->>Client: Retrieve stock
    Client->>Client: Start client span
    Client->>Inventory: GET with traceparent
    Inventory->>Inventory: Extract context and start server span
    Inventory->>Inventory: Run and end quote span
    Inventory->>InventoryQueue: Enqueue sampled quote span if space permits
    Inventory-->>Client: Write stock response
    par Inventory finishes request handling
        Inventory->>InventoryQueue: End server span and enqueue if sampled and space permits
    and Checkout processes the stock response
        Client->>Client: Decode stock reply
        Client->>CheckoutQueue: End client span and enqueue if sampled and space permits
        Client-->>Checkout: Return decoded stock reply
        Checkout-->>Caller: Write checkout response
        Checkout->>CheckoutQueue: End server span and enqueue if sampled and space permits
    end
```
1. **Caller** sends the checkout request. **Checkout** starts a server span before running the controller.
2. **Checkout** asks **RestClient** to retrieve stock. **RestClient** starts a client span under the active checkout span.
3. **RestClient** sends `traceparent` identifying the client span. **Inventory** extracts that context and starts a server span with the client span as its parent.
4. **Inventory** runs the stock quote and ends its child span. The local span processor attempts to enqueue it if it was sampled.
5. **Inventory** writes the stock response and ends its server span as request handling finishes. That span can enter inventory's export queue independently of checkout's processing of the response.
6. **RestClient** decodes the stock reply, then stops its observation, ending the client span and making it eligible for enqueueing before `.body(...)` returns to the controller.
7. **Checkout** writes the checkout response and ends its server span as request handling finishes. Each service's background worker drains its own queue; the response arrows show writes, not when the caller receives the response or when spans arrive at the receiver.

Follow the request more closely. In checkout, `ServerHttpObservationFilter` starts the server observation with a `ServerRequestObservationContext`. That context gives the tracing handler access to the incoming servlet request, so it can look for propagation headers before creating the span. With no incoming context, the tracing implementation generates a trace ID and a span ID. The filter opens the observation's scope for request handling. A scope is the interval during which the observation and its span are current for the executing thread. This is how code farther down the call stack finds the parent without taking a trace ID as a method argument.

Next, `CheckoutController` runs `.retrieve().body(StockReply.class)`. `DefaultRestClient`, the framework implementation of `RestClient`, starts a client observation for the exchange. Its `ClientRequestObservationContext` gives the tracing handler access to the outgoing request. The sender handler, `PropagatingSenderTracingObservationHandler`, starts a client span under the current checkout span and injects its context into the request before the HTTP exchange. This is also why starting a new span only after receiving the response would be too late: the downstream service needs its parent ID when it receives the request.

Inventory's servlet filter repeats the server observation lifecycle, but this time `PropagatingReceiverTracingObservationHandler` extracts a remote parent. No checkout thread or Java object crossed the network; inventory has the identifiers carried by the HTTP header. It starts its own span on its request thread. When `Observation.observe(...)` invokes the stock quote lambda, it starts the quote observation and makes it current for the lambda. It closes the scope and stops the observation when the lambda finishes, recording an error on the observation if the operation fails. Closing the scope restores the previously current observation rather than leaving the quote active for later work.

Stopping an observation invokes the tracing handler that ends its span. The OpenTelemetry SDK's `BatchSpanProcessor` queues ended sampled spans for export and a worker drains batches to the OTLP exporter. You can think of an ended span as a record containing IDs, timing, and attributes. The queue is bounded: it absorbs short mismatches between recording and export rates, not an unlimited receiver outage. If the receiver cannot keep up and the queue fills, you can lose spans even while the applications still serve their requests.

### See It Yourself

With both services and the receiver running, send the same request with a known remote parent and the sampled bit set:

```bash
curl --fail --silent --show-error \
  -H 'traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' \
  http://localhost:8080/checkouts/SKU-42
```

Find that trace ID in the Collector output. Checkout's server span should name `00f067aa0ba902b7` as its parent. There is no record for that parent in the Collector because `curl` only supplied a header. Then match the checkout client span's ID to the inventory server span's parent ID. Match the inventory server span's ID to the quote span's parent ID. If you want to see where the trace crosses the process boundary, set breakpoints in `PropagatingSenderTracingObservationHandler.onStart` in checkout and `PropagatingReceiverTracingObservationHandler.onStart` in inventory. Resume checkout after inspecting the sender; until the HTTP request is sent, inventory cannot extract anything.

**Key points**
- Boot wires the registry and handlers at startup; HTTP traffic creates the observations at runtime.
- Scope makes a parent current on a thread; the HTTP header transports its identity to another process.
- Ending a span and delivering it to a receiver are separate steps.

## Where Traces Break

A missing branch in a trace can mean two different things. Propagation may have failed, so the downstream span exists under another trace ID. Or propagation may have worked, but a span was never recorded or delivered. Separate these cases before changing sampling settings or adding instrumentation.

```mermaid
flowchart TD
    Missing["Missing inventory branch"]
    Header{"Expected traceparent arrives?"}
    Propagation["Check client and intermediaries"]
    Local{"Sampled inventory server span ends?"}
    Recording["Check instrumentation and sampling"]
    Parent{"Expected trace ID and parent span ID?"}
    Extraction["Check receiver extraction and trust policy"]
    Delivery["Check export and backend"]
    Missing --> Header
    Header -->|No| Propagation
    Header -->|Yes| Local
    Local -->|No| Recording
    Local -->|Yes| Parent
    Parent -->|No| Extraction
    Parent -->|Yes| Delivery
```
1. **Missing inventory branch** means the viewer shows checkout but not its expected inventory operation. Start with one known request and confirm that checkout made the inventory call.
2. **Expected traceparent arrives?** checks that inventory receives a valid `traceparent` carrying the expected trace ID and checkout client span ID.
3. If not, **Check client and intermediaries**: verify the client uses the configured builder, then check whether a proxy or other intermediary changed or dropped the header.
4. If the header arrives, check locally whether inventory finishes a sampled server span. If it does not, check instrumentation, sampling, and whether the request has finished.
5. If a sampled span ends, compare its trace ID and parent span ID with the expected IDs. If either differs, check receiver-side context extraction and the policy for accepting remote parents.
6. Once a sampled span with the expected IDs ends, **Check export and backend**: look for exporter failures, saturation, or a viewer query that filters out inventory.

### A client that bypasses instrumentation

Here are both versions of the client factory. Do not manually copy the inbound `traceparent` to repair the wrong version. That would present the upstream span as the parent of the inventory server and skip the outbound client span. The configured client creates the right parent for this particular call.

```java
package com.example.checkout;

import org.springframework.web.client.RestClient;

final class UnobservedInventoryClient {

    static RestClient create(String baseUrl) {
        return RestClient.create(baseUrl); // Wrong here: bypasses Boot's builder.
    }
}

final class ObservedInventoryClient {

    static RestClient create(RestClient.Builder builder, String baseUrl) {
        return builder.baseUrl(baseUrl).build(); // Uses the injected builder.
    }
}
```

### Work that changes threads

An executor runs submitted tasks on worker threads. If checkout moves its inventory call to a worker, the request thread's current observation is not automatically available there. The client may still be instrumented and produce a span, but without a restored parent it can start a new trace.

For an executor managed by your application, Spring's `ContextPropagatingTaskDecorator` captures context at task submission and restores it around execution. It uses Micrometer Context Propagation, which captures values exposed by registered thread-local accessors. Use this approach on the executor that actually receives the work, with the observation and tracing accessors for your setup. It cannot carry context through an unrelated executor that you never configured.

```java
package com.example.checkout;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.task.support.ContextPropagatingTaskDecorator;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;

@Configuration(proxyBeanMethods = false)
class CheckoutWorkerConfiguration {

    @Bean
    ThreadPoolTaskExecutor checkoutWorker() {
        var executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(4);
        executor.setMaxPoolSize(8);
        executor.setQueueCapacity(64);
        executor.setTaskDecorator(new ContextPropagatingTaskDecorator()); // Restore context on workers.
        return executor;
    }
}
```

This is an optional change, not a reason to move the synchronous example onto another thread. A task decorator adds work on submission and execution. For small tasks that run at high rates, that work matters. If a task deliberately outlives the request, decide whether making it a child of a finished request span accurately describes its role.

### Load makes gaps more likely

Recording every request increases work on application threads and puts more records into export queues. It also costs network bandwidth and storage. If an endpoint handles 2,000 requests per second and produces four spans per request, sampling every request makes it eligible to produce 8,000 spans per second. That is an estimate from the design, not a measured exporter capacity.

Use a production sampling setting that matches the traffic and the investigation you need to support. For example, this setting selects about one in 100 new root traces over time. With parent-based sampling, downstream services follow the inherited decision; they do not each roll their own independent probability for the same trace.

```yaml
management:
  tracing:
    sampling:
      probability: 0.01
```

This is head sampling: the decision is made near the beginning, before you know the result. A later error cannot retroactively recover spans you did not record. Tail sampling makes the retention decision later, after a collector sees spans from a trace. It can retain more failure examples, but it requires sending data to that decision point, buffering it long enough to decide, and routing related spans so the sampler sees enough of the trace. It does not repair missing instrumentation.

Treat externally supplied trace headers as untrusted. A public caller can send its own trace ID and set the sampled flag; if your entry point honors that decision, callers can influence how much trace data you record. Define which ingress paths accept remote parents and which start fresh. Never use trace identifiers for identity or authorization. Keep tokens and personal data out of custom attributes, and review captured URLs and headers as carefully as the fields you add yourself.

**Key points**
- A broken trace can be a propagation problem, a recording decision, or an export failure.
- Restore context at a thread boundary rather than rebuilding the trace from an ID string.
- Size sampling for real traffic and treat export capacity and incoming headers as production concerns.

## What Distributed Tracing Is NOT

```mermaid
flowchart LR
    Incident["Checkout slows down"]
    Trace["Trace: one request path"]
    Logs["Logs: event details"]
    Metrics["Metrics: rates and distributions"]
    Incident --> Trace
    Incident --> Logs
    Incident --> Metrics
```
1. **Checkout slows down** is the observation that starts the investigation. It does not identify which service or resource caused the slowdown.
2. **Trace: one request path** shows where a recorded request spent time and links checkout's operation to inventory's.
3. **Logs: event details** provide messages emitted during execution, such as the reason an inventory call was rejected. A trace ID in those messages lets you look up events for the same request.
4. **Metrics: rates and distributions** show how often the problem occurs and how latency changes across many requests, including requests not represented in the traces you retained.

### Not a replacement for logs

A span can identify the failed operation and carry a small amount of useful context. It is not a transcript. If an inventory response was rejected because a contract changed, a log can say which required field was missing. Keep that explanation in a useful log message; do not copy entire payloads into span attributes just to make the trace self-contained.

### Not a census of requests

A trace viewer shows what was recorded, delivered, and retained. Counting error spans in a head-sampled view is not the same as counting failed requests. The distinction is sharper if the sampling pipeline deliberately retains more errors or slow traces. Use request metrics for an error rate, and use traces to understand individual examples that contribute to it.

### Not a profiler or a proof of cause

A profiler measures where a program spends resources, such as CPU time, inside a process. A span measures the elapsed interval between instrumentation points. A long inventory server span can reflect CPU work, a lock, a database wait, or time spent waiting for another resource. Start with the interval that needs explaining, then choose a tool that can distinguish those possibilities.

**Key points**
- Traces link operations, logs describe events, and metrics describe populations.
- A trace can show where to look without proving why that time was spent.

## Putting It All Together

Return to the 480 ms checkout. You can now find a trace with a 390 ms checkout client span and an 85 ms inventory server span. First verify that the spans belong to the same call: the inventory server's parent must be that client span, not merely another span in the same trace. Then compare the timed boundaries. The 305 ms difference is time the inventory server span did not account for. Connection acquisition, an intermediary, and response handling are hypotheses, not conclusions.

```mermaid
flowchart TD
    Request["Reproduce one checkout"]
    Tree["Verify the span tree"]
    Compare["Compare client and server"]
    Investigate["Measure the suspected wait"]
    Verify["Check the fix under load"]
    Request --> Tree
    Tree --> Compare
    Compare --> Investigate
    Investigate --> Verify
```
1. **Reproduce one checkout** with a known sampled request. Save its trace ID so you can isolate the test from other traffic.
2. **Verify the span tree** by matching parent span IDs across the client and server. If you cannot reconstruct the tree, diagnose propagation or delivery before interpreting durations.
3. **Compare client and server** to decide whether most of the elapsed time falls inside or outside the measured inventory operation.
4. **Measure the suspected wait** with instrumentation appropriate to the hypothesis. If you suspect connection acquisition, measure acquisition time or inspect the connection pool's pending work before changing its size.
5. **Check the fix under load** with request latency metrics and a few traces. The metrics tell you whether the improvement holds across requests; the traces tell you whether the original path changed as expected.

Start with automatic HTTP spans at the services' boundaries. Add an observation like `inventory.quote` when it explains an otherwise opaque interval. A span for every helper method costs more to produce and read, and it is unlikely to make the next diagnosis easier. The goal is a trace that gives you a concrete next measurement, not the largest tree you can render.

**Key points**
- Prove the parent-child relationship before comparing durations.
- Use a trace gap to form a hypothesis, then measure the suspected wait.
- Keep spans that answer operational questions and verify improvements with metrics under load.
