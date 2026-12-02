# Distributed Tracing

A checkout request takes 900 milliseconds, but both checkout and inventory look healthy on their dashboards. Those dashboards summarize many requests. You need to know what happened to this one: did checkout wait for inventory, or did it spend most of the time before it called inventory?

You can search both sets of logs, but matching by timestamp gets unreliable when requests overlap. Adding a shared request ID helps you find related log lines. It still does not tell you which operation started another, or whether their timings overlapped.

Now give each timed operation a record called a *span*. The checkout request gets one span, its outbound HTTP call gets another, and inventory records the request it receives. Each span has its own ID and can name a parent. All the spans for this checkout share a trace ID.

When the next slow request arrives, you can read those relationships instead of guessing from timestamps. If the outbound call occupies only 40 milliseconds of the 900-millisecond request, inventory is not where you should start.

**Distributed tracing is the practice of recording timed operations as spans and carrying their shared trace identity across process boundaries so you can reconstruct one request’s path.**

## Follow One Checkout

Start at the boundary you want to explain. A caller sends `GET /checkout/PEN-42`. Checkout asks inventory for the current stock, and inventory performs a local lookup. The two HTTP boundaries and the lookup answer different questions: how long checkout took, how long checkout waited for the call, and how much of inventory’s time went to its own work.

A *root span* has no parent. A span’s *kind* describes its role: `SERVER` handles an inbound request, `CLIENT` makes an outbound request, and `INTERNAL` records work inside a process. The arrows here show parent relationships, not a series of non-overlapping durations.

```mermaid
flowchart TD
    A["Checkout SERVER"] --> B["Checkout CLIENT"]
    B --> C["Inventory SERVER"]
    C --> D["Inventory lookup INTERNAL"]
```
1. **Checkout SERVER** is the root for this request because the caller did not send trace context.
2. **Checkout CLIENT** is a child of **Checkout SERVER**. It measures the outbound call from checkout’s point of view.
3. **Inventory SERVER** is a child of **Checkout CLIENT**. Inventory learns that parent from the request header, not from checkout’s logs.
4. **Inventory lookup INTERNAL** is a child of **Inventory SERVER**. It measures the lookup separately from inventory’s HTTP handling.

*Trace context* is the small set of values needed to continue a trace. It does not contain the spans themselves. *Propagation* is copying that context into an outgoing carrier, such as HTTP headers, and reading it from the carrier at the receiving end. This example uses the W3C Trace Context format. A header from checkout to inventory could look like this:

```http
traceparent: 00-a1b2c3d4e5f60718293a4b5c6d7e8f90-7c9a2100de635b42-01
```

The fields are the format version, the 32-character trace ID, the 16-character ID of the sending span, and the trace flags. Here `01` has the sampled bit set. The sending span is **Checkout CLIENT**. Inventory keeps the trace ID, generates its own span ID, and stores `7c9a2100de635b42` as its parent ID. Reusing that value as inventory’s own span ID would collapse two operations into one identity.

Within a process, a *scope* makes a span current for a block of work and restores the previous span when that block ends. Across processes, the header carries the relationship. Those are separate mechanisms: a scope in checkout cannot make a span current on an inventory thread.

**Key points**
- Share the trace ID across the request; give each span its own ID.
- The sender’s span ID becomes the receiver’s parent ID.
- A scope makes context current locally; propagation carries it across a boundary.

## Build the Two Services

Use one Java 25 application and run it twice. A Spring profile selects which controller a process creates. The `checkout` profile exposes the customer-facing route, and the `inventory` profile exposes the stock route. Two processes matter here: they force the parent relationship to cross HTTP.

Micrometer Observation provides an API for recording the lifecycle of an operation. Its `ObservationRegistry` holds the handlers that act on that lifecycle, including handlers that create spans. OpenTelemetry supplies the tracing implementation and sends finished spans using the OpenTelemetry Protocol, or OTLP. A collector is a separate process that receives that telemetry.

```mermaid
flowchart LR
    A["Caller"] --> B["Checkout on 8080"]
    B --> C["Inventory on 8081"]
    B --> D["Collector on 4318"]
    C --> D
```
1. **Caller** sends the checkout request to **Checkout on 8080**.
2. **Checkout on 8080** makes the stock request to **Inventory on 8081**, carrying the trace context with it.
3. **Checkout on 8080** exports its finished spans to **Collector on 4318** separately from serving HTTP.
4. **Inventory on 8081** exports its own spans to **Collector on 4318**. It does not send them back in the stock response.

Use this `pom.xml`. The Spring Boot parent manages library versions. The web starter provides Spring MVC, the servlet-based HTTP stack, and the REST client starter provides Boot’s configurable `RestClient.Builder`. Actuator and the OpenTelemetry starter bring in the observation and tracing integrations used here.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>tracing-lab</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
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
            <artifactId>spring-boot-starter-actuator</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-opentelemetry</artifactId>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

Put the three classes under `src/main/java/com/example/tracing`, each in a file named after the class. The application entry point does not create a tracer or an exporter itself.

```java
package com.example.tracing;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class TracingApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(TracingApplication.class, arguments);
    }
}
```

The checkout controller builds its client once, from the injected builder. The builder is the integration point: it already carries the application’s observation registry. You do not write a `traceparent` header in the controller.

```java
package com.example.tracing;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;

@Profile("checkout")
@RestController
public class CheckoutController {

    private static final Logger LOGGER = LoggerFactory.getLogger(CheckoutController.class);

    private final RestClient stockClient;

    public CheckoutController(RestClient.Builder builder,
            @Value("${inventory.base-url}") String inventoryUrl) {
        this.stockClient = builder.baseUrl(inventoryUrl).build(); // Keep Boot's observation registry.
    }

    @GetMapping("/checkout/{sku}")
    public String checkout(@PathVariable("sku") String sku) {
        LOGGER.info("Checking inventory for checkout");
        return stockClient.get()
                .uri("/stock/{sku}", sku)
                .retrieve()
                .body(String.class);
    }
}
```

Inventory adds one custom observation around the lookup. It uses a fixed `stock.source` value. A *low-cardinality* field has a small, bounded set of values, so it can describe the operation without creating a separate metrics series for every SKU. The lookup is deliberately in memory; the observation marks the place where a real implementation might read from a local cache or database.

```java
package com.example.tracing;

import io.micrometer.observation.Observation;
import io.micrometer.observation.ObservationRegistry;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Profile;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@Profile("inventory")
@RestController
public class InventoryController {

    private static final Logger LOGGER = LoggerFactory.getLogger(InventoryController.class);

    private final ObservationRegistry observationRegistry;

    public InventoryController(ObservationRegistry observationRegistry) {
        this.observationRegistry = observationRegistry;
    }

    @GetMapping("/stock/{sku}")
    public String stock(@PathVariable("sku") String sku) {
        int available = Observation.createNotStarted("inventory.lookup", observationRegistry)
                .lowCardinalityKeyValue("stock.source", "demo")
                .observe(() -> {
                    LOGGER.info("Looking up available stock");
                    return "PEN-42".equals(sku) ? 7 : 0;
                });
        return "available=" + available;
    }
}
```

Set `src/main/resources/application.yml` as follows. *Sampling* is the decision about which traces to record. The probability of `1.0` makes each locally rooted lab request eligible for recording, so you do not have to repeat the request until one appears. It does not guarantee delivery to the collector.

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
      probability: 1.0 # Record every local root in this lab.
  opentelemetry:
    tracing:
      export:
        otlp:
          endpoint: http://localhost:4318/v1/traces
---
spring:
  config:
    activate:
      on-profile: inventory
  application:
    name: inventory
server:
  port: 8081
```

**Key points**
- Inject Boot’s `RestClient.Builder` to keep HTTP observation and propagation.
- Use a custom observation to distinguish meaningful work, not to wrap every method.
- Give each exporting service a distinct application name.

## Under the Hood

At startup, Boot configures an `ObservationRegistry`, tracing handlers, and the OpenTelemetry SDK. It registers Spring’s `ServerHttpObservationFilter` for servlet requests and configures the `RestClient.Builder` with the registry. The `OtelTracer` bridge adapts Micrometer’s `Tracer` API to OpenTelemetry. The SDK’s `SdkTracerProvider` holds tracing configuration, including the sampler and span processors. Boot wires the tracing infrastructure at startup and provides a separate, configured `RestClient.Builder` at each injection point. Request spans are created at runtime as the corresponding operations begin.

At runtime, there are two lifecycles to keep separate. A request thread starts and ends its observations while handling HTTP. Finished spans then move through an export pipeline that sends telemetry independently. The same HTTP request can succeed even when the collector receives none of its spans.

```mermaid
sequenceDiagram
    participant Caller
    participant Checkout
    participant Client as RestClient
    participant Inventory
    participant Collector
    Caller->>Checkout: GET /checkout/PEN-42
    Checkout->>Client: body(String.class) triggers the exchange
    Client->>Inventory: GET /stock/PEN-42 + traceparent
    par Business response path
        Inventory->>Inventory: Observe inventory.lookup
        Inventory-->>Client: HTTP 200 with stock
        Note over Client,Inventory: No guaranteed order between response receipt and inventory span end
        Client-->>Checkout: Return decoded text after closing scope and stopping client observation
        Checkout-->>Caller: HTTP 200 with stock
        Note over Caller,Checkout: No guaranteed order between response receipt and checkout span end
    and Independent inventory SDK worker
        Inventory-->>Collector: Export batches of spans that have already ended
    and Independent checkout SDK worker
        Checkout-->>Collector: Export batches of spans that have already ended
    end
```
1. **Caller → Checkout.** `ServerHttpObservationFilter` starts an observation with a `ServerRequestObservationContext`, which carries the servlet request and response. Micrometer’s `PropagatingReceiverTracingObservationHandler` checks for incoming context. There is none, so it starts a server span without a remote parent. The filter opens the observation’s scope before passing the request down the filter chain. Spring MVC’s `DispatcherServlet` then dispatches to the matched controller.
2. **Checkout → RestClient.** Calling `retrieve()` prepares response handling. Calling `body(String.class)` triggers the exchange. Spring’s `DefaultRestClient` creates a `ClientHttpRequest` and starts a client observation with a `ClientRequestObservationContext` that carries that request. The checkout server span is current, so the client span is its child.
3. **RestClient → Inventory.** `PropagatingSenderTracingObservationHandler` injects the new client span’s context into the HTTP headers before `ClientHttpRequest.execute()` sends them. Micrometer’s `OtelPropagator` bridges to OpenTelemetry propagation. On a different request thread in **Inventory**, the servlet filter starts an observation and the receiver handler extracts the incoming context. It creates a new server span under the remote client span.
4. **Inventory → Inventory.** `Observation.observe(...)` starts `inventory.lookup`, opens a scope, runs the lambda, and closes the scope and stops the observation. This observation has no transport carrier. `DefaultTracingObservationHandler` creates an ordinary child span under the inventory server span. The lookup log runs with that child current; after the lambda, the server span is current again.
5. **Inventory → RestClient.** **Inventory** writes its stock response. Its servlet filter closes the scope and stops the server observation as the synchronous filter chain unwinds. That cleanup is not synchronized with **RestClient** receiving the response. The client observation measures the exchange from checkout’s side, including body decoding, not just inventory’s controller time.
6. **RestClient → Checkout.** After decoding the body, **RestClient** closes the client observation’s scope, restoring the checkout server span. It then stops the client observation before returning the decoded text.
7. **Checkout → Caller.** **Checkout** writes `available=7`, not the trace, in the response body. Its servlet filter stops the server observation as the filter chain unwinds; the caller may receive the response before or after that cleanup.
8. **Inventory → Collector.** The SDK can export the ended lookup and inventory server spans from **Inventory**. It does not wait for checkout’s root span.
9. **Checkout → Collector.** The SDK can export the ended client and server spans from **Checkout**. The last two arrows show independent exports, not a promised arrival order.

The active observation and active tracing context are scoped to the execution thread in this synchronous example. OpenTelemetry’s context holds the active span; Micrometer’s observation context holds operation data used by handlers, such as the HTTP carrier or the lookup’s key-value fields. Spring Boot’s log correlation uses the logging *mapped diagnostic context* (MDC), a map of values accessible to the log formatter. It can print the current `traceId` and `spanId`. That map is not what crosses the network; the request headers do.

When a sampled span ends, the SDK’s `BatchSpanProcessor` attempts to enqueue it without waiting for space. If the bounded queue is full, it drops the span. A background worker drains batches and invokes the OTLP HTTP exporter, `OtlpHttpSpanExporter`. Batching avoids an export request for every operation and keeps collector round trips out of the controller. Because spans are exported independently, a trace backend groups them by trace ID and reconstructs parent edges from span IDs. A missing parent may mean missing telemetry, not a different call path.

### See It Yourself

For local inspection, save this as `otel-collector.yml`. This collector accepts OTLP over HTTP and prints received span data with its `debug` exporter. It does not store a searchable trace history. Keep the detailed exporter local: span attributes can contain values you would not want to print in shared logs.

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
exporters:
  debug:
    verbosity: detailed
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [debug]
```

Start the collector and build the application from the project directory:

```bash
docker run --detach --rm --name tracing-collector \
  --publish 127.0.0.1:4318:4318 \
  --volume "$PWD/otel-collector.yml:/etc/otelcol/config.yaml:ro" \
  otel/opentelemetry-collector:0.120.0

mvn clean package
```

Run these two commands in separate terminals:

```bash
java -jar target/tracing-lab-0.0.1-SNAPSHOT.jar --spring.profiles.active=inventory
```

```bash
java -jar target/tracing-lab-0.0.1-SNAPSHOT.jar --spring.profiles.active=checkout
```

Once both applications are listening, issue one request and follow the collector logs:

```bash
curl -fsS http://localhost:8080/checkout/PEN-42
printf '\n'
docker logs --follow tracing-collector
```

The response body is `available=7`. After the export worker flushes, find the four spans by trace ID and compare the inventory server’s parent ID with the checkout client’s span ID. The application log lines should share that trace ID, but their span IDs should differ: checkout logs in its server scope, inventory in its lookup scope.

To watch propagation rather than export, set breakpoints at `OtelPropagator.inject` in checkout and `OtelPropagator.extract` in inventory. Inspect the outgoing `traceparent` after injection and the incoming header at extraction. That separates “the header did not reach inventory” from “inventory created the right span but did not export it.”

**Key points**
- Spring observations mark the operation boundaries; Micrometer handlers create and propagate spans at those boundaries.
- Request threads scope active spans; the SDK exports ended spans from a separate worker.
- Verify propagation with the header and parent IDs, not just with matching log timestamps.

## Production Pitfalls

### The HTTP call works, but the trace splits

This client still sends the stock request and still gets `available=7`. The mistake is on the construction line: the static builder does not pick up Boot’s application observation registry.

```java
package com.example.tracing;

import org.springframework.web.client.RestClient;

public final class UninstrumentedStockClient {

    private final RestClient stockClient;

    public UninstrumentedStockClient(String inventoryUrl) {
        this.stockClient = RestClient.builder() // Bypasses Boot's configured builder.
                .baseUrl(inventoryUrl)
                .build();
    }

    public String stock(String sku) {
        return stockClient.get()
                .uri("/stock/{sku}", sku)
                .retrieve()
                .body(String.class);
    }
}
```

In this lab, with no other HTTP instrumentation, the raw client creates no checkout client span and sends no trace context. Inventory still observes its incoming request, but starts a new root. The fix is the constructor in `CheckoutController`: inject the configured builder, then apply the base URL. Copying the incoming header manually is not equivalent. It can carry the trace ID while omitting the outbound span that measures the actual wait.

### The trace breaks at a thread handoff

An executor schedules work to run on another thread. Passing a lambda to a plain executor does not capture the submitting thread’s current span. The wrong method below asks the worker for its context, where there is normally no parent. The right method captures the parent before submission and creates a child on the worker.

```java
package com.example.tracing;

import io.micrometer.tracing.Span;
import io.micrometer.tracing.Tracer;
import java.util.concurrent.Executor;

public final class InventoryFollowUp {

    private final Executor executor;
    private final Tracer tracer;

    public InventoryFollowUp(Executor executor, Tracer tracer) {
        this.executor = executor;
        this.tracer = tracer;
    }

    public void submitWithoutParent(Runnable followUp) {
        executor.execute(() -> runFollowUp(tracer.nextSpan(), followUp)); // Looks on the worker.
    }

    public void submitWithParent(Runnable followUp) {
        Span parent = tracer.currentSpan(); // Capture it on the submitting thread.
        executor.execute(() -> {
            Span child = parent == null ? tracer.nextSpan() : tracer.nextSpan(parent);
            runFollowUp(child, followUp);
        });
    }

    private void runFollowUp(Span span, Runnable followUp) {
        span.name("inventory.follow-up").start();
        try (Tracer.SpanInScope scope = tracer.withSpan(span)) {
            followUp.run();
        } catch (RuntimeException | Error failure) {
            span.error(failure);
            throw failure;
        } finally {
            span.end();
        }
    }
}
```

This helper illustrates the handoff; it is not wired into the HTTP lab. The fixed version propagates a tracing parent, not the entire servlet request or its security context. The worker opens and closes its own scope so a reused thread does not retain the wrong span. The worker span measures execution, not the time the task spent waiting in the executor queue. If queue delay is what you need to diagnose, measure it separately.

### The collector cannot keep up

*Head sampling* makes a recording decision when the trace starts, before the result is known. A parent-based sampler uses the upstream decision for child spans, so services do not independently flip a coin for each hop. Even when a trace is not recorded, its context can still propagate. The recording decision and export capacity are two different limits.

```mermaid
flowchart TD
    A["New root"] --> B{"Record at entry?"}
    B -->|No| C["Propagate without export"]
    B -->|Yes| D["Finish sampled span"]
    D --> E{"Queue has room?"}
    E -->|No| F["Drop span"]
    E -->|Yes| G["Batch and send to collector"]
```
1. **New root** reaches **Record at entry?**. The sampler makes its decision before it knows the request’s latency or status.
2. On **No**, **Propagate without export** preserves trace context for downstream work, but there is no recorded span to export for that decision.
3. On **Yes**, **Finish sampled span** produces completed span data when the operation ends.
4. **Queue has room?** checks the bounded export queue for that data. The application does not wait for the collector to acknowledge the request.
5. On **No**, **Drop span** protects the application from unbounded telemetry memory growth. The resulting trace can have gaps.
6. On **Yes**, **Batch and send to collector** moves the export off the request thread. An accepted queue entry is still not proof that the collector received it.

Do not carry the lab’s `1.0` into production by default. For example, at 10,000 new traces per second and four recorded spans per trace, a 5% head sampling rate implies about 2,000 spans per second before export losses. That is a sizing calculation, not a benchmark. More calls per request, more attributes, or independently sampled downstream traffic affect the actual load. Set a budget in spans and bytes, and watch exporter failures and collector drops alongside application CPU and memory.

For example, append this profile document to `application.yml`. Activate `production` alongside the service profile only after choosing capacity and an approved collector endpoint. The endpoint must include the OTLP HTTP trace path, such as `/v1/traces`.

```yaml
---
spring:
  config:
    activate:
      on-profile: production
management:
  tracing:
    sampling:
      probability: 0.05 # Example budget for locally rooted traces, not a default.
  opentelemetry:
    tracing:
      export:
        otlp:
          endpoint: ${OTLP_TRACES_ENDPOINT}
```

Head sampling can miss the rare timeout you care about. *Tail sampling* decides later, using spans that have already arrived, so it can prefer traces with errors or long durations. The cost moves to the collection tier: it must receive candidate spans, buffer them while it waits, and route spans for the same trace to the same decision point. It cannot recover spans discarded in an application’s export queue or traces never recorded at the head. Start with head sampling unless the incidents you need to investigate justify that extra traffic and state.

Keep request bodies, tokens, and customer identifiers out of span attributes. High-cardinality values might not become metrics tags, but they can still be stored on spans. Inspect what automatic instrumentation records, including URLs, before opening export to production traffic.

**Key points**
- A successful HTTP call does not prove that context propagated.
- Capture context before an asynchronous handoff and close the scope on the receiving thread.
- Budget for both sampling and export; neither prevents losses at the other stage.

## What Distributed Tracing Is NOT

Several kinds of evidence can describe the same checkout incident. Choose based on the question you need to answer, not on which interface you already have open.

```mermaid
flowchart LR
    Q["Incident question"] --> M["Metrics for frequency"]
    Q --> T["Traces for request timing"]
    Q --> L["Logs for local detail"]
    Q --> A["Audit records for accountability"]
```
1. From **Incident question**, choose **Metrics for frequency** when you need the rate of timeouts or the share of requests over your latency target.
2. Choose **Traces for request timing** when you need to see which instrumented operation consumed time in one request.
3. Choose **Logs for local detail** when you need the local facts a span leaves out, such as which fallback branch ran.
4. Choose **Audit records for accountability** when you need a durable record of an actor and an action, independent of sampling.

### Not a service-wide latency report

A slow trace shows that one recorded request was slow. It does not tell you how many users saw the problem. Use metrics that cover the request population to establish the size of the incident, then use traces to investigate examples. A set of traces selected for errors or long latency is especially unsuitable for estimating typical performance.

### Not a complete execution record

Spring records the HTTP boundaries in this lab and the lookup you instrumented. It does not record every method call. A missing child could mean uninstrumented work, an unsent header, or export loss. Use correlated logs for local decisions that matter, and add a span only when its timing would change where you investigate.

### Not proof of identity

A trace header is caller-supplied correlation data, not authentication. A matching trace ID does not prove who called you or whether two requests came from the same user. If you must know who changed a checkout rule, write an audit record using authenticated identity and an explicit retention policy. Sampling and telemetry outages must not decide whether that record exists.

**Key points**
- Metrics quantify incidents; traces explain individual requests.
- A trace shows instrumented work, not everything the process did.
- Trace context correlates operations; it neither authenticates callers nor supplies an audit record.

## Putting It All Together

Suppose a recorded checkout takes 900 milliseconds. The checkout client span takes 780 milliseconds, the inventory server span takes 720, and `inventory.lookup` takes 18. These are illustrative durations. Do not add them: the client interval already includes time spent waiting for inventory, and the inventory server interval includes the lookup.

```mermaid
flowchart TD
    A["Slow Checkout SERVER"] --> B{"Parent chain complete?"}
    B -->|No| C["Check propagation and export"]
    B -->|Yes| D["Compare nested intervals"]
    D --> E["Investigate inventory outside lookup"]
```
1. **Slow Checkout SERVER** is the root span you picked from the incident window. Use its trace ID to find the related spans.
2. At **Parent chain complete?**, verify that the checkout client is a child of the checkout server, the inventory server is a child of that client, and the lookup is a child of the inventory server.
3. On **No**, **Check propagation and export**. A new inventory trace ID points toward a propagation problem; a shared trace ID with a missing span calls for checking instrumentation, sampling, and delivery.
4. On **Yes**, **Compare nested intervals** to find where the time was spent. Compare durations and relationships before interpreting small timestamp differences across hosts, whose clocks may be offset.
5. **Investigate inventory outside lookup** because the inventory server interval is long and the measured lookup is short. Check inventory logs under the same trace ID. If they cannot distinguish the remaining work, instrument one suspected stage and compare another request.

Do not call the 60-millisecond difference between client and inventory server spans “network latency.” The two intervals start and stop at different boundaries. Client connection acquisition, time before the inventory observation starts, and response handling can contribute to that difference. If you need to isolate one of those costs, measure it at its own boundary.

Your smoke test should assert more than `available=7`. Check that there is one trace, that the HTTP client-to-server parent edge crosses the service boundary, and that the custom lookup has the correct local parent. Then use the same checks after changing client construction, adding an async handoff, or moving the collector. Those changes can preserve the business response while breaking the evidence you need when it slows down.

**Key points**
- Check trace structure before drawing conclusions from a missing span.
- Compare nested durations; do not sum them or treat their difference as network time.
- Verify both the business response and the cross-service parent relationship.
