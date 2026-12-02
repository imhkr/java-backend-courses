# Logs, Metrics and Traces

At 12:05, the checkout team hears that an order took two seconds to submit. The application log contains hundreds of lines from the same minute. One says that order `ORD-4821` reached the shipping quote service. It tells you what happened to that order, but not how many other customers were waiting.

The next time it happens, you open a chart that summarizes request duration. It shows that the slowest requests got slower while checkout traffic stayed steady. Now you know this is more than one customer report, but the chart cannot tell you where those requests spent their time.

You open a recorded request timeline. The checkout service spent most of the two seconds waiting for a shipping quote, and the shipping service recorded a long wait for one of its own dependencies. That gives you a place to investigate. It does not yet tell you why the dependency was slow.

You return to the log for that request and find that checkout retried the quote. Now you can ask a better question: did the first call time out because the dependency was already overloaded, or did retries make a smaller problem worse? Each kind of evidence narrowed the search in a different way.

**Logs, metrics, and traces are three kinds of observability data: logs record individual events, metrics summarize measurements across events, and traces show how operations within a request relate and how long they take.**

## Three Questions, Three Signals

Observability is the ability to investigate what a running system is doing from the evidence it emits. That evidence is called telemetry. A signal is one kind of telemetry. When you add code or configuration to produce a signal, you are instrumenting the application.

A **log** answers, “What happened in this instance?” A log record can carry a timestamp, a severity such as `INFO` or `WARN`, a message, and details about the event. An order ID belongs here when your data policy permits it: if support gives you `ORD-4821`, you can search for that order. A log record is evidence of what the application recorded, not proof that an unrecorded action never happened.

A **metric** answers, “How often, how much, or how long?” A counter accumulates the number of events. A timer records durations and also counts the events it times. A metric can have tags, which are key-value labels such as `outcome=failed`. Tags let you group measurements without storing a record for every order. A timer can show that checkout got slower, but it cannot reconstruct the steps of `ORD-4821`.

A **trace** answers, “Where did this request spend time?” A span is a timed operation within a trace. A checkout request might have a span for handling the inbound HTTP request, a child span for calling shipping, and another span recorded by the shipping service. A parent-child relationship identifies the parent context used to create the child span; it does not by itself prove what triggered the child. It does not mean that all children ran one after the other.

```mermaid
flowchart TD
    A["Checkout incident"] --> B["How widespread?"]
    A --> C["Where did time go?"]
    A --> D["What happened to this order?"]
    B --> E["Metric: checkout durations"]
    C --> F["Trace: checkout and shipping spans"]
    D --> G["Log: order event and outcome"]
```

1. **Checkout incident** is the starting point. A complaint is useful evidence, but it does not yet tell you which question to investigate first.
2. **How widespread?** leads to **Metric: checkout durations**. Compare request counts and duration measurements over the same interval to see whether the slowdown affected more than one request.
3. **Where did time go?** leads to **Trace: checkout and shipping spans**. Compare the time covered by checkout with the time covered by its shipping call to choose the next operation to inspect.
4. **What happened to this order?** leads to **Log: order event and outcome**. Search for the order and read what the application actually observed, such as a timeout or an eventual success.

The order is not fixed. During a broad outage, start with a metric so you do not pick an unusual request and mistake it for the norm. For a support ticket about one missing order, start with its log and use metrics to see whether other customers may be affected. A trace is most useful when the request crossed a boundary or did enough work that a single duration cannot tell you where to look.

**Key points**
- Logs describe events, metrics describe groups of measurements, and traces describe execution paths.
- Choose the signal that answers your current question, then use another signal to check your interpretation.
- A signal can only answer questions about work you instrumented and data you retained.

## Instrument a Checkout Request

Build a small Spring Boot application that accepts an order ID and asks a shipping service for a quote. Use `spring-boot-starter-webmvc` for the inbound HTTP endpoint, `spring-boot-starter-restclient` for the outbound call, and `spring-boot-starter-actuator` for observability infrastructure and the local metrics endpoint. Actuator is Spring Boot’s set of management features, separate from the HTTP endpoints that serve your application’s users.

Micrometer is the instrumentation library used here. An *observation* is a named operation with a start, a stop, and optional details. An `ObservationRegistry` holds the configuration that decides which handlers react to those lifecycle events. The observation API is not itself a trace exporter. With Actuator’s metrics setup, the example records a timer; producing and exporting spans also requires a configured tracing implementation and exporter. Keeping that distinction visible avoids a common surprise: creating an observation does not mean you can open a trace in a remote viewer.

Put this configuration in `src/main/resources/application.yml`:

```yaml
checkout:
  shipping-base-url: http://localhost:8081

management:
  endpoints:
    web:
      exposure:
        include: [health, metrics] # Local inspection only.
```

The shipping service is a separate dependency. For this exercise it only needs to answer `GET /quotes/{orderId}` on port `8081` with a text body, for example `standard:499`. The code passes that value through without interpreting it. It treats a failed HTTP call differently from an empty successful response, and it makes no claim that obtaining a quote means an order was saved or a payment was taken.

Create the application entry point in `CheckoutApplication.java`:

```java
package com.example.checkout;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CheckoutApplication {

    public static void main(String[] args) {
        SpringApplication.run(CheckoutApplication.class, args);
    }
}
```

Create the outbound client in `ShippingQuoteClient.java`. Inject the Boot-configured `RestClient.Builder` rather than creating a fresh builder: that keeps the HTTP client’s observation configuration when you set the base URL.

```java
package com.example.checkout;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
public class ShippingQuoteClient {

    private final RestClient restClient;

    public ShippingQuoteClient(
            RestClient.Builder builder,
            @Value("${checkout.shipping-base-url}") String baseUrl) {
        this.restClient = builder.baseUrl(baseUrl).build(); // Keep Boot's configuration.
    }

    public String fetchQuote(String orderId) {
        String quote = restClient.get()
                .uri("/quotes/{orderId}", orderId)
                .retrieve()
                .body(String.class);

        if (quote == null || quote.isBlank()) {
            throw new IllegalStateException("Shipping returned an empty quote");
        }
        return quote;
    }
}
```

Create `CheckoutController.java`. The controller names the business operation `checkout.quote`, records whether it succeeded, and writes an event for the result. The order ID is useful to someone investigating a single checkout, but it must not become a label on the duration metric.

```java
package com.example.checkout;

import io.micrometer.observation.Observation;
import io.micrometer.observation.ObservationRegistry;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class CheckoutController {

    private static final Logger LOGGER =
            LoggerFactory.getLogger(CheckoutController.class);

    private final ShippingQuoteClient shippingQuoteClient;
    private final ObservationRegistry observationRegistry;

    public CheckoutController(
            ShippingQuoteClient shippingQuoteClient,
            ObservationRegistry observationRegistry) {
        this.shippingQuoteClient = shippingQuoteClient;
        this.observationRegistry = observationRegistry;
    }

    @PostMapping("/checkouts/{orderId}/quote")
    public String quote(@PathVariable("orderId") String orderId) {
        return Observation.createNotStarted("checkout.quote", observationRegistry)
                .observe(() -> fetchObservedQuote(orderId));
    }

    private String fetchObservedQuote(String orderId) {
        try {
            String quote = shippingQuoteClient.fetchQuote(orderId);
            recordOutcome("success");
            LOGGER.info("event=checkout_quote_completed orderId={}", orderId);
            return quote;
        } catch (RuntimeException failure) {
            recordOutcome("failed");
            LOGGER.warn("event=checkout_quote_failed orderId={} failureType={}",
                    orderId, failure.getClass().getSimpleName());
            throw failure;
        }
    }

    private void recordOutcome(String outcome) {
        Observation current = observationRegistry.getCurrentObservation();
        if (current != null && "checkout.quote".equals(current.getContext().getName())) {
            current.lowCardinalityKeyValue("outcome", outcome); // Two possible values.
        }
    }
}
```

The outcome is set after the shipping call returns or throws, but only if `checkout.quote` is current. “Current” means the observation associated with the active execution scope, not the latest request across the process. Disabling `checkout.quote` can leave the inbound HTTP observation current; the name check prevents this controller from tagging it. The catch block records a stable, useful event and rethrows the exception; it does not turn a failed quote into a successful response. This lesson leaves HTTP error mapping to the application rather than prescribing it as part of instrumentation.

```mermaid
flowchart TD
    A["POST checkout quote"] --> B["checkout.quote observation"]
    B --> C["ShippingQuoteClient"]
    C --> D["Valid quote"]
    C --> E["Quote call throws RuntimeException"]
    D --> F["Success tag and INFO log"]
    E --> G["Failed tag and WARN log"]
    F --> H["Stop observation"]
    G --> H
```

1. **POST checkout quote** enters the controller through the mapped route. **checkout.quote observation** wraps only the business operation, so its duration is not necessarily the full HTTP request duration.
2. **ShippingQuoteClient** asks the dependency for a quote using the configured HTTP client. Keeping this boundary explicit gives you a separate place to measure the outgoing exchange.
3. **Valid quote** leads to **Success tag and INFO log**. The tag supports grouping; the log tells you which order the application handled.
4. **Quote call throws RuntimeException** leads to **Failed tag and WARN log**. This includes the `IllegalStateException` raised for an empty or blank body. The controller rethrows the exception.
5. **Stop observation** runs on either path. Completing the observation on failure matters because otherwise the duration data would systematically exclude some of the requests most worth investigating.

**Key points**
- Name the business operation separately from the inbound and outbound HTTP operations.
- Put bounded outcomes in metric tags and permitted identifiers in event logs.
- Use the configured HTTP client builder, and distinguish recording a timer from exporting a trace.

## Under the Hood

Before any request arrives, Spring Boot configures the `ObservationRegistry` and the metrics infrastructure supplied by Actuator. A `MeterRegistry` holds meters, the objects that accumulate metric measurements. A meter’s identity includes its name and tag set. A metrics observation handler turns a completed observation into a timer sample. A `Timer` holds aggregate measurements, not the order and stack of calls that produced each sample. If you configure tracing as well, tracing handlers react to the observation lifecycle and maintain spans.

Boot also configures the server and the `RestClient.Builder` with access to the observation registry. The `ShippingQuoteClient` constructor builds a reusable `RestClient` once at startup. It does not build a new client for every quote. What gets created or selected at runtime is the per-operation state: the observation and its context, the active scope, the meter for the final tag set, and, when enabled, the spans for that request.

```mermaid
sequenceDiagram
    participant Web as Web
    participant App as Checkout
    participant Obs as Observation
    participant Http as RestClient
    participant Ship as Shipping
    Web->>App: Call quote handler
    App->>Obs: Start and open scope
    App->>Http: Fetch quote
    Http->>Ship: GET quote
    Ship-->>Http: Return quote
    Http-->>App: Return decoded body
    App->>App: Tag success and log event
    App->>Obs: Close scope and stop
    App-->>Web: Return quote
```

1. **Web** calls the **Checkout** quote handler after Spring MVC selects the route and extracts `orderId`. The inbound HTTP observation can already be active by this point.
2. **Checkout** starts **Observation** and opens its scope. That scope makes the business operation current while its callback runs, so nested work can associate itself with it.
3. **Checkout** asks **RestClient** to fetch the quote. The client instruments the outgoing HTTP exchange using its configured registry.
4. **RestClient** sends `GET quote` to **Shipping**. With tracing and propagation configured, the outbound request can carry the trace context across the network.
5. **Shipping** responds to **RestClient**. If shipping also instruments requests and reads the propagated context, it can record its own work as part of the same trace.
6. **RestClient** returns the decoded body to **Checkout**. This is the successful path; an HTTP or decoding failure would instead throw an exception back to checkout.
7. **Checkout** tags the result as successful and logs the event. It does this before stopping the business observation so that its final outcome is available to the handler that records the timer.
8. **Checkout** closes the scope and stops **Observation**. Closing restores the enclosing scope for the rest of request handling; stopping lets handlers record duration and finish the span if tracing is enabled.
9. **Checkout** returns the quote to **Web**, which writes the HTTP response. The inbound server observation covers work outside the controller, so its duration and the business timer need not match.

The servlet entry point for HTTP observations is Spring’s `ServerHttpObservationFilter`. A servlet filter wraps request processing before the controller is called. The filter’s observation gives you the server’s view of the exchange. The explicit `checkout.quote` observation starts later and stops earlier, so you can distinguish a slow business operation from time spent elsewhere in request handling. Neither duration is the customer’s browser-to-browser elapsed time.

When `Observation.observe(...)` runs the callback, it starts the operation, opens the scope, reports an exception to the observation if the callback throws, and stops the operation even on failure. The `Observation.Context` is the per-operation state that carries details such as key-values and an error. The scope is different: it controls which observation is current for the executing code. If a client opens a nested scope, closing it restores the previous one. On this synchronous path, those changes happen on the servlet request thread. If you submit work to a separate executor, do not assume that thread can see the same current observation.

The outgoing call is synchronous from the caller’s point of view. The request thread cannot complete the checkout operation until the client has a result or throws. Inside Spring Framework, `DefaultRestClient` uses a `ClientHttpRequestFactory` to create the outgoing request. The HTTP client observation describes the exchange at that boundary, not the shipping service’s internal work. With context propagation, the sender writes identifiers into HTTP headers and the receiver reads them. The trace ID identifies the whole trace; the span ID identifies an operation within it. No Java thread or observation object crosses the network.

If the quote call throws a `RuntimeException`, the controller logs the exception type and rethrows it. With the business observation enabled, `observe` closes the scope, reports the error, and stops the observation. A thrown `Error` also reaches `observe` for error reporting and cleanup, but bypasses the controller’s catch block. On stop, Micrometer’s `DefaultMeterObservationHandler` uses the observation name and tag values to find or register the appropriate timer and record the elapsed time. Subsequent checkouts with the same meter identity update the same meter. The timer aggregates measurements on the application side; a metrics reader does not have to scan log lines to calculate the count. A tracing handler, if configured, can finish a span independently of what the metrics reader does.

The `LOGGER.info(...)` call follows a separate path. SLF4J is the logging API; in a default Boot logging setup, Logback is the implementation. It checks the logger’s effective level, and enabled events go to destinations such as the console through components called appenders. The observation does not create this application event for you. Conversely, logging that a quote succeeded does not increment `checkout.quote`; the observation handler records the timer.

### See It Yourself

With checkout listening on `8080` and shipping listening on `8081`, make the quote request before querying the meter. The business timer is recorded as observed work finishes, so querying it before any checkout runs need not find it.

```bash
curl -i -X POST http://localhost:8080/checkouts/ORD-4821/quote

curl -fsS http://localhost:8080/actuator/metrics/checkout.quote

curl -fsS \
  'http://localhost:8080/actuator/metrics/checkout.quote?tag=outcome:success'
```

Look at the timer’s count and total time. Make another successful call and compare them. You should see the count increase without getting a separate metric label for `ORD-4821`. To follow the Java path in a debugger, put a breakpoint in `DefaultMeterObservationHandler.onStop` and inspect the observation name when the checkout call finishes. You may also stop for the inbound or outbound HTTP observations; use the name to tell the three boundaries apart.

**Key points**
- Startup wires registries, handlers, and the reusable client; requests create observation state and record measurements.
- An observation scope is local execution state; sending trace context across HTTP is a separate operation.
- The business timer, server observation, client observation, and log event describe different boundaries.

## What Breaks Under Load

Cardinality is the number of distinct values a label can take. For metrics, combinations of label values matter because each distinct set can create another time series: a sequence of measurements for the same metric identity. Adding the result `success` or `failed` creates at most two values for that tag. Adding a distinct order ID per request can create a new series for every order. That costs memory in the application registry and increases the work of transferring and storing the measurements.

```java
package com.example.checkout;

import io.micrometer.observation.Observation;

public final class QuoteTagExamples {

    private QuoteTagExamples() {
    }

    public static void tagWrong(Observation observation, String orderId) {
        observation.lowCardinalityKeyValue("order.id", orderId); // One value per order.
    }

    public static void tagRight(Observation observation, boolean succeeded) {
        observation.lowCardinalityKeyValue(
                "outcome", succeeded ? "success" : "failed"); // Bounded values.
    }
}
```

The same mistake can happen without an explicit tag if you use the expanded URL `/quotes/ORD-4821` as a metric label. The example supplies the template `/quotes/{orderId}` and passes the value separately. A template describes the operation; the expanded path describes one execution. Apply the same reasoning to customer IDs, full error messages, and arbitrary values supplied by callers.

Logs have a different cost. A burst of failures can create a burst of expensive records just when CPU, disk, or network capacity is already scarce. The exercise logs successes so you can see the difference between an event and a timer. In a high-volume service, decide whether success logs are worth storing, or whether the timer gives you enough evidence until you enable more detailed logging for a particular investigation. Do not set every logger to `DEBUG` during an incident without considering the extra load and the data those logs can contain.

Traces have a volume problem too. Sampling determines which traces are recorded or retained. A policy can select all, some, or none. Selecting fewer traces can reduce recording or storage costs, depending on where the decision is made, but can leave you without a trace for a rare failure. An exporter sends telemetry out of the application; a slow or unavailable destination can lead to queued, delayed, or dropped data, depending on its configuration. A missing trace is not evidence that the request never occurred.

```mermaid
flowchart TD
    A["Traffic or failure spike"] -->|If using| B["Per-order metric tags"]
    A -->|If logging| C["Every failure detail"]
    A -->|If exporting| D["All spans"]
    B -->|With new order IDs| E["Meter count can grow"]
    C -->|With repeated failures| F["Log volume can surge"]
    D -->|If export cannot keep up| G["Export backlog can grow"]
    E --> H["Keep bounded tags"]
    F --> I["Keep useful events"]
    G --> J["Set trace volume limits"]
```

1. **Traffic or failure spike** raises the amount of work the application and its telemetry pipeline have to handle at the same time.
2. **Per-order metric tags** make **Meter count can grow** a problem because each new label set can register another meter. **Keep bounded tags** limits the number of distinct identities regardless of how many orders arrive.
3. Logging **Every failure detail** makes **Log volume can surge** more likely, particularly when repeated failures each attach the same large details. **Keep useful events** means recording the operation and outcome without dumping every payload or repeating the same exception at every layer.
4. Exporting **All spans** increases the data the destination must accept, so **Export backlog can grow** if it cannot keep up. **Set trace volume limits** means choosing sampling and bounded buffering appropriate for the workload, then checking whether telemetry is delayed or dropped.

Protect telemetry as you would other operational data. Do not put credentials, request bodies, or payment data into example logs made real. Even order IDs can be sensitive; use them only where your policy permits. The `metrics` exposure in this lesson is for a local exercise. In a deployment, choose deliberately who can reach management endpoints and what data those endpoints reveal.

**Key points**
- Bound metric tag values before adding a new dimension.
- Decide what to retain when traffic spikes, not after the telemetry pipeline saturates.
- Treat missing records as an evidence gap, and protect the data you do collect.

## What Observability Is NOT

```mermaid
flowchart TD
    A["Evidence from checkout"] --> B["Log: quote timed out"]
    A --> C["Metric: durations rise"]
    A --> D["Trace: shipping wait"]
    B --> E["Not an audit trail"]
    C --> F["Not a request replay"]
    D --> G["Not a root-cause verdict"]
```

1. **Evidence from checkout** gives you three views of one incident. None can answer every question just because it describes the same application.
2. **Log: quote timed out** leads to **Not an audit trail**. An event says what this code reported; ordinary logging does not assure that all required events are retained and reviewable.
3. **Metric: durations rise** leads to **Not a request replay**. Aggregated durations show a change across requests but do not contain the sequence of calls for an individual order.
4. **Trace: shipping wait** leads to **Not a root-cause verdict**. The trace locates the wait from an instrumented component’s perspective; more evidence is needed to explain the wait.

### Not an Audit Trail

An audit trail records actions with explicit guarantees about what is captured, who can access it, and how it is retained. An operational log can be filtered by level, lose records in a failing pipeline, or contain multiple attempts for the same order. Do not tally `checkout_quote_completed` events to reconcile payments or prove that all orders were fulfilled. The code logs receipt of a quote, not a committed business transaction.

### Not a Request Replay

A timer summarizes a population of observations. A mean duration is total recorded time divided by the number of observations; it can stay low even when a small group of users waits much longer. A high percentile describes the duration at or below which a high share of observations fall. Looking at percentiles or distribution data, when configured, helps you see slow requests that the mean conceals. It still does not tell you which order was slow. The local metrics endpoint in this lesson lets you inspect the meter; it does not give you historical charts by itself.

### Not a Root-Cause Verdict

A long shipping client span tells you that checkout spent time at the shipping boundary. It does not distinguish time waiting for a connection, time on the network, or time doing work inside shipping. Compare the client span with the corresponding server span if you have both. Also check whether the trace instrumented the dependency you suspect. It is better to say “we localized the wait to this boundary” than “shipping was the cause” when the evidence only supports the first statement.

**Key points**
- Keep audit requirements separate from ordinary diagnostic logging.
- Use metrics to quantify a pattern without asking them to reconstruct individuals.
- Use a trace to narrow the search, then test the suspected cause with other evidence.

## Putting It All Together

Return to the complaint about a two-second checkout. First, define what failed from the user’s perspective: completing checkout took too long. Pick the inbound HTTP measurements to estimate how widespread that delay was at the service boundary. Then compare them with `checkout.quote`. If both slow down over the same period, the quote operation is a reasonable place to look. If only the server measurements rise, widen the search beyond the quote operation rather than blaming shipping by habit.

Next, open a retained trace from that interval. If checkout’s shipping call accounts for most of the elapsed time, compare the outbound span with the receiving span. Then read the logs for concrete events: did a dependency time out, did it return an error, or did the application make multiple attempts? A trace with two overlapping spans does not mean those durations should be added; compare their positions on the timeline.

```mermaid
flowchart TD
    A["Slow checkout report"] --> B["Compare HTTP and quote metrics"]
    B -->|HTTP and quote both slower| C["Inspect a checkout trace"]
    B -->|Only HTTP slower| D["Inspect other request work"]
    C --> E["Read logs for the slow operation"]
    D --> E
    E --> F["State evidence and next check"]
```

1. **Slow checkout report** names the symptom in user terms and gives you a time window.
2. **Compare HTTP and quote metrics** separates time measured at the HTTP boundary from time measured inside the quote operation. Use matching time windows and comparable traffic when making the comparison.
3. If **HTTP and quote both slower**, **Inspect a checkout trace** to see whether the two measurements describe the same slow path. A correlated rise in aggregate metrics is a reason to look, not proof that one operation caused the other.
4. If **Only HTTP slower**, **Inspect other request work** rather than assuming that checkout spent the extra time waiting for shipping. Check other parts of the request and intervals the quote timer does not cover.
5. **Read logs for the slow operation** on either branch. Look for the event closest to the operation in question, not merely the first warning in the same minute.
6. **State evidence and next check** explicitly. For example: checkout and quote durations rose together; a recorded trace located most of the wait at the shipping call; next, compare that client wait with shipping’s server-side work.

Try the workflow with the example before relying on it in an incident. Make a successful quote request, stop the local shipping service, and repeat the request. You should have a success and a failure to compare, a warning tied to the failed order, and timer measurements separated by outcome. When tracing is configured, inspect the failed path too. If the call could not establish a connection, the client can record an attempted call even though shipping had no request to record. That absence is consistent with the failure you created; it is not a broken trace by itself.

The goal is not to emit three kinds of data for every line of code. It is to instrument meaningful boundaries so you can answer three questions under pressure: how large is the problem, where should we look next, and what happened in this instance?

**Key points**
- Measure the user-facing boundary and the work you may need to distinguish inside it.
- Compare signals over the same period, without treating agreement as proof of causation.
- Exercise success and failure paths before depending on the evidence in production.
