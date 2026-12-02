# Metrics and Dashboards

At 10:05, customers start reporting that the order status page goes blank after checkout. The checkout team can reproduce it once, but a refresh works. The order service runs three replicas, or separate copies of the same application, and a successful refresh might have reached a different copy.

The team checks whether the order service is still running. All three replicas answer their health checks. That rules out one explanation, but it doesn't tell the team whether `GET /orders/{orderId}` is serving customers successfully.

Now put three charts on the same timeline: completed lookups per second, the percentage that returned a server error, and the percentage that finished within 250 milliseconds. Traffic holds steady and most responses are fast, but the server-error percentage jumps. Customers aren't mainly waiting longer; more of them are getting a fast failure.

A fourth chart counts results from the order catalog, the component that looks up an order. Its `unavailable` result rises at the same time. The team still has to find out why the catalog is unavailable, but it knows which operation to investigate and how many requests are affected.

**A metric is a numeric measurement of a system over time, and a dashboard is a set of views that uses those measurements to answer an operational question.**

## Measure the Order Lookup

Start with the question you'll ask during an incident: **Are customers getting their order status, and are they getting it quickly enough?** Answer for one route first. A route is a method and a path template, such as `GET /orders/{orderId}`. Mixing that route with health checks and fast endpoints can hide its failures in a healthy-looking service-wide average.

```mermaid
flowchart LR
    Page["Order status page"] --> Service["Order service"]
    Service --> Catalog["Order catalog"]
    Service --> HTTP["HTTP measurements"]
    Catalog --> Results["Catalog results"]
    HTTP --> Dashboard["Route dashboard"]
    Results --> Dashboard
```
1. **Order status page → Order service:** The page requests one customer's order, so the service boundary is where you can count what the page asked for and how the service answered.
2. **Order service → Order catalog:** The service attempts the lookup before it can decide what response to send.
3. **Order service → HTTP measurements:** The web layer records the response status and elapsed time, regardless of which catalog result produced the response.
4. **Order catalog → Catalog results:** The application classifies the lookup as found, missing, or unavailable. Those categories explain more than the HTTP status alone.
5. **HTTP measurements → Route dashboard:** The dashboard shows how much work the route completes and whether its responses are fast and successful.
6. **Catalog results → Route dashboard:** A separate panel shows the operation's outcome mix on the same timeline, so you can compare it with the HTTP symptoms.

A **counter** is a running total that increases until its process restarts. If a counter goes from 400 to 460 in one minute, it recorded 60 more events in that interval. The total isn't current traffic. A *rate* expresses the change per second, which lets you compare windows of different lengths.

A **timer** counts completed operations and accumulates their durations. It can also publish a **histogram**, which counts observations against configured boundaries. A bucket with an upper boundary of 250 milliseconds includes everything at or below 250 milliseconds, including the observations in the 100-millisecond bucket. You can answer a deadline question from buckets without storing a row for every request.

A **tag** is a named dimension attached to a measurement, such as `result=unavailable`. Prometheus calls these dimensions *labels*. A **time series** is the sequence of values for one metric name and one distinct set of labels. Keep the labels that change what you would do during an incident. `result` distinguishes outcomes worth investigating; `orderId` creates a different series for each order without improving the route-level decision.

HTTP measurements and catalog results have different counting boundaries. A catalog success means the service found an order. It does not prove that encoding the response succeeded or that the browser received it. A catalog miss is an expected `404 Not Found` for this example, not a server failure. Decide what each measure means before you put it on a chart.

**Key points**
- Start with one operation and a question you can answer from its measurements.
- Use rates for event volume and histogram buckets for latency deadlines.
- Keep HTTP responses and internal outcomes separate; they count different things.

## Instrument the Order Service

Spring Boot Actuator exposes operational endpoints. Micrometer is the library the application uses to record measurements, and a Micrometer **registry** is where it registers those measurements and makes them available for export. Use Boot's HTTP instrumentation for request durations and add a counter only for the business detail that the HTTP measurement doesn't know: the catalog result.

Use this `pom.xml` with Java 25. The Spring Boot parent manages the versions of the dependencies in the example.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
                             https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>orders</artifactId>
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
            <artifactId>spring-boot-starter-actuator</artifactId>
        </dependency>
        <dependency>
            <groupId>io.micrometer</groupId>
            <artifactId>micrometer-registry-prometheus</artifactId>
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

Place the application settings in `src/main/resources/application.yml`. This example binds to the local machine. The `slo` setting configures histogram boundaries; it does not set a timeout or make the application meet an objective.

```yaml
server:
  address: 127.0.0.1
spring:
  application:
    name: orders
management:
  endpoints:
    web:
      exposure:
        include: health,metrics,prometheus
  metrics:
    distribution:
      slo:
        http.server.requests: 50ms,100ms,250ms,500ms,1s
```

Put each Java type in its matching source file under `src/main/java/com/example/orders/`. The catalog is a local fixture: it needs no database and gives you repeatable responses while you learn to read the charts.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrdersApplication {
    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}
```

```java
package com.example.orders;

import java.util.Optional;

import org.springframework.stereotype.Service;

@Service
public class OrderCatalog {
    public Optional<OrderView> find(String orderId) {
        return switch (orderId) {
            case "ord-42" -> Optional.of(new OrderView(orderId, "PLACED"));
            case "ord-503" -> throw new Unavailable();
            default -> Optional.empty();
        };
    }

    public record OrderView(String orderId, String status) {}

    static final class Unavailable extends RuntimeException {}
}
```

The controller classifies exactly one result for each of the three expected paths. It doesn't catch all exceptions: an unexpected programming error should not be reported as catalog unavailability.

```java
package com.example.orders;

import java.util.Optional;

import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import com.example.orders.OrderCatalog.OrderView;

@RestController
@RequestMapping("/orders")
public class OrderController {
    private final OrderCatalog catalog;
    private final Counter found;
    private final Counter missing;
    private final Counter unavailable;

    public OrderController(OrderCatalog catalog, MeterRegistry registry) {
        this.catalog = catalog;
        this.found = registry.counter("orders.lookup", "result", "found"); // Fixed label values.
        this.missing = registry.counter("orders.lookup", "result", "missing");
        this.unavailable = registry.counter("orders.lookup", "result", "unavailable");
    }

    @GetMapping("/{orderId}")
    public ResponseEntity<OrderView> find(@PathVariable("orderId") String orderId) {
        try {
            Optional<OrderView> order = catalog.find(orderId);
            if (order.isPresent()) {
                found.increment();
                return ResponseEntity.ok(order.orElseThrow());
            }
            missing.increment();
            return ResponseEntity.notFound().build();
        } catch (OrderCatalog.Unavailable failure) {
            unavailable.increment();
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).build();
        }
    }
}
```

```mermaid
flowchart LR
    Get["GET one order"] --> Lookup["Catalog lookup"]
    Lookup --> Found["Found"]
    Lookup --> Missing["Missing"]
    Lookup --> Down["Unavailable"]
    Found --> Ok["200 and found counter"]
    Missing --> NotFound["404 and missing counter"]
    Down --> Failure["503 and unavailable counter"]
```
1. **GET one order → Catalog lookup:** The controller passes the path's order ID to `OrderCatalog.find`, where it is needed to select the order.
2. **Catalog lookup → Found → 200 and found counter:** The catalog returns a record. The controller increments `found` and returns the record with `200 OK`.
3. **Catalog lookup → Missing → 404 and missing counter:** The catalog returns an empty result. The controller increments `missing` and returns `404 Not Found`.
4. **Catalog lookup → Unavailable → 503 and unavailable counter:** The fixture throws `OrderCatalog.Unavailable`. The controller increments `unavailable` and returns `503 Service Unavailable`, which distinguishes temporary failure from an absent order.

Prometheus runs outside the application. A **scrape** is a periodic HTTP request that reads the current exported measurements. For a local Prometheus process, save this as `prometheus.yml`. The job name labels the group of scrape targets; a target is an address Prometheus polls.

```yaml
global:
  scrape_interval: 15s

scrape_configs:
  - job_name: orders
    metrics_path: /actuator/prometheus
    static_configs:
      - targets:
          - "127.0.0.1:8080"
```

With Maven and Prometheus installed, run the application and Prometheus in separate terminals from the project directory:

```bash
mvn spring-boot:run
```

```bash
prometheus --config.file=prometheus.yml
```

Both processes run on the same host in this setup. Inside a container, `127.0.0.1` refers to that container, not to a JVM on the host or in another container. In production, let your collector reach a private management endpoint and expose only what it needs. A scrape can reveal route names, traffic volumes, and other operational details.

**Key points**
- Use Boot's HTTP timer and add custom instrumentation only for a different question.
- Register counters once with a bounded set of result values.
- Prometheus pulls metrics from Actuator independently of application traffic.

## Under the Hood

At startup, Boot configures a `PrometheusMeterRegistry` because the Prometheus registry dependency is present. A meter is the Micrometer object representing a measurement, such as a `Counter` or `Timer`. The registry remembers meters by `Meter.Id`: the metric name and its tags identify a meter, and its type must stay consistent. The three catalog counters are registered when Spring constructs `OrderController`. They exist before the first lookup.

Boot also configures HTTP observations for the servlet application. An **observation** represents work with a start, a stop, and contextual information about that work. Spring's `ServerHttpObservationFilter` creates one for the request, and Micrometer's `DefaultMeterObservationHandler` turns the completed observation into a timer measurement. The infrastructure exists at startup; the HTTP timer for a particular route and status combination is registered when that combination is recorded.

```mermaid
sequenceDiagram
    participant C as Client
    participant F as Filter
    participant M as MVC
    participant O as Observation
    participant H as Micrometer observation handler
    participant R as Micrometer meter registry
    participant P as Prometheus
    C->>F: Send lookup request
    F->>O: Start observation
    O->>H: Start timer sample
    F->>M: Continue filter chain to MVC
    M-->>F: Return control (status on response, route in observation context)
    F->>O: Stop observation
    O->>H: Invoke onStop
    H->>R: Get or register timer and record elapsed time
    P->>R: Scrape through Actuator
    R-->>P: Return counters and buckets
    P->>P: Store time series samples
```
1. **Client → Filter:** The client sends `GET /orders/ord-42`. Tomcat dispatches this synchronous request on a servlet thread, where `ServerHttpObservationFilter` creates a `ServerRequestObservationContext`.
2. **Filter → MVC:** The filter starts the observation before continuing the servlet filter chain. `DefaultMeterObservationHandler` starts a `Timer.Sample`, which holds a start reading from a monotonic clock. MVC's `DispatcherServlet` then dispatches the request to the controller.
3. **MVC → Filter:** The MVC handler mapping finds `/orders/{orderId}` and makes that template available to the observation. The controller returns a response, MVC writes it, and control returns through the filter chain with the resulting HTTP status.
4. **Filter → Registry:** The filter stops the observation. The observation handler selects the `http.server.requests` timer using the measurement's low-cardinality tags, such as route template, method, and status. It gets or registers that timer and records the elapsed time using the sample.
5. **Prometheus → Registry:** On its own schedule, Prometheus calls `/actuator/prometheus`. The diagram folds the HTTP endpoint into this arrow: `PrometheusScrapeEndpoint` asks the Prometheus client's `PrometheusRegistry` for a snapshot. That registry collects the current values from the `PrometheusMeterRegistry` that was registered with it, and the endpoint writes them in the Prometheus text format. This request can run on a different servlet thread from the lookup.
6. **Registry → Prometheus:** The registry returns the current aggregates in the scrape response. The HTTP timer exports counts, elapsed-time sums, and histogram buckets; the catalog counters export their running totals. No individual order record is returned.
7. **Prometheus → Prometheus:** Prometheus adds target labels such as `job` and `instance` and appends timestamped samples to its time-series database. A later dashboard query reads those stored samples, not live data from the order controller.

The timer uses the route template because the handler mapping knows which route matched. With no match, there may be no template to attach. That matters when a release breaks routing: a query filtered to `/orders/{orderId}` can lose volume rather than show a spike in that route's `404` counts. Check broader request or gateway measurements when the route itself might no longer be reached.

A servlet timer is not a browser stopwatch. It measures the observed handling of the request in the application. It excludes time spent waiting before Tomcat invokes the filter and network time outside the observed interval. Blocking request or response I/O inside that interval can still contribute to the recorded duration. If the process dies before a request completes, that request can't add a completed timing sample. This is one reason completed throughput can fall during an overload while the latency of the surviving responses looks acceptable.

Micrometer keeps running aggregates in the process instead of saving a list of request durations. The scrape reads these aggregates while request threads may still be updating them. It isn't a transaction across all meters: a catalog counter can include a lookup whose HTTP response hasn't finished yet. Across a useful time window, the two measurements can tell a consistent story without having identical totals at every instant.

The two clocks also serve different purposes. The monotonic clock gives the application elapsed time even if the wall clock is adjusted. The scrape timestamp tells Prometheus when it observed the totals. A point on the dashboard represents what could be calculated from a series of scrapes, not the exact arrival time of a particular request.

### See It Yourself

Send one request for each outcome, then inspect the timer in Actuator and the series in the scrape response:

```bash
for order_id in ord-42 ord-missing ord-503; do
  curl -sS -o /dev/null -w '%{http_code}\n' \
    "http://127.0.0.1:8080/orders/$order_id"
done

curl -fsS -G 'http://127.0.0.1:8080/actuator/metrics/http.server.requests' \
  --data-urlencode 'tag=uri:/orders/{orderId}'

curl -fsS 'http://127.0.0.1:8080/actuator/prometheus' |
  grep -E '^(orders_lookup_total|http_server_requests_seconds_(count|sum|bucket))'
```

The fixture returns `200`, `404`, and `503` in that order. In the scrape, look for `uri="/orders/{orderId}"`, not `uri="/orders/ord-42"`. Repeat one lookup and watch its count increase. To follow the Java call order in a debugger, put breakpoints in `OrderController.find` and `DefaultMeterObservationHandler.onStop`. Send one lookup and inspect the observation name and tags at the second breakpoint. Other observed requests can hit it too, so check the route before drawing a conclusion.

**Key points**
- Boot builds the instrumentation at startup; observed tag combinations determine which HTTP timers appear.
- The observation stops on request handling; a later scrape reads the accumulated measurements.
- An application timer measures completed handling, not everything a customer waited for.

## Build a Dashboard That Survives Load

Use Grafana to display the stored measurements. Add a Prometheus data source pointing to `http://127.0.0.1:9090` if Grafana runs on the same host. A panel is one view within the dashboard. Each panel below runs a query written in **PromQL**, the Prometheus query language. Use the same time range across panels so an operator can line up changes without guessing.

```mermaid
flowchart LR
    Data["Stored samples"] --> Rate["Rate per series"]
    Rate --> Counts["Sum all-request and 5xx rates"]
    Counts --> Traffic["Volume and errors"]
    Rate --> Buckets["Sum bucket rates by boundary"]
    Buckets --> Percentile["Latency percentile"]
    Rate --> Deadline["Sum rates for the deadline bucket"]
    Deadline -->|Within-deadline rate| Fraction["Deadline fraction"]
    Counts -->|All-request rate| Fraction
```
1. **Stored samples → Rate per series:** Calculate the change per second for each series separately, so a restart in one replica doesn't look like a reset in all replicas.
2. **Rate per series → Sum counts → Volume and errors:** Add the request rates across replicas. For errors, divide the rate of server errors by the rate of all requests in the same population.
3. **Rate per series → Sum by bucket boundary → Latency percentile:** Add matching histogram buckets across replicas, then estimate the percentile for all requests together.
4. **Rate per series → Select deadline bucket → Deadline fraction:** Select the bucket for the configured deadline and divide its total rate by the request rate from the same population.

### Completed Requests and Server Errors

Plot completed lookups per second. The metric ending in `_count` is a timer's running count; `rate` estimates its per-second change over the specified window. Calculate `rate` before `sum` because each replica can restart independently. Five minutes is a useful starting window for this example's 15-second scrapes: it smooths brief fluctuations, at the cost of making quick changes less sharp.

```promql
sum(rate(http_server_requests_seconds_count{
  job="orders", method="GET", uri="/orders/{orderId}"
}[5m])) # Calculate each series rate before adding replicas.
```

For the server-error panel, use the same filters and add a status matcher to the numerator. Display it as a percentage on a 0–100 scale.

```promql
100 *
(
  sum(rate(http_server_requests_seconds_count{
    job="orders", method="GET", uri="/orders/{orderId}", status=~"5[0-9]{2}"
  }[5m]))
  or vector(0)
)
/
sum(rate(http_server_requests_seconds_count{
  job="orders", method="GET", uri="/orders/{orderId}"
}[5m]))
```

The `or vector(0)` supplies a zero numerator if no `5xx` series exists. It works here because the sum produces a single result with no grouping labels. It does not supply a denominator. If there are no requests, the percentage is undefined; if there are no usable samples, the panel can be empty. Don't configure either case to display as a healthy zero. And don't copy the fallback unchanged into a panel grouped by route or instance: it won't create a zero for each group.

### Latency Across Replicas

The 95th percentile, or **p95**, is the time at or below which roughly 95 percent of the measured requests finished. Prometheus estimates it from the histogram. The `le` label means “less than or equal to” and identifies each bucket boundary. Keep that label when you combine buckets.

```promql
histogram_quantile(
  0.95,
  sum by (le) (
    rate(http_server_requests_seconds_bucket{
      job="orders", method="GET", uri="/orders/{orderId}"
    }[5m])
  )
) # Merge matching buckets before estimating the percentile.
```

The following query runs, but it answers the wrong question. It computes a p95 for each instance and then averages those values. If one replica handles ten requests and another handles a thousand, it gives their percentiles equal weight. Even weighting those percentiles by traffic wouldn't reconstruct the combined distribution.

```promql
avg(
  histogram_quantile(
    0.95,
    sum by (instance, le) (
      rate(http_server_requests_seconds_bucket{
        job="orders", method="GET", uri="/orders/{orderId}"
      }[5m])
    )
  )
) # Wrong: an average of instance percentiles is not the route percentile.
```

If the question is whether responses finished within 250 milliseconds, use the boundary you configured instead of inferring the answer from p95. The query below displays the percentage of completed requests in that bucket. It doesn't interpolate inside a bucket, though `rate` still estimates changes from scrapes.

```promql
100 *
sum(rate(http_server_requests_seconds_bucket{
  job="orders", method="GET", uri="/orders/{orderId}", le="0.25"
}[5m]))
/
sum(rate(http_server_requests_seconds_count{
  job="orders", method="GET", uri="/orders/{orderId}"
}[5m]))
```

This panel includes fast failures. If a catalog outage turns slow successes into fast `503` responses, the deadline percentage can improve while the customer experience worsens. Keep the server-error panel beside it. If your actual objective is *successful and within 250 milliseconds*, add the success-status filter to the **numerator** and keep all eligible requests in the denominator. Define what counts as eligible before turning that query into an objective.

### Catalog Outcomes and Scrape Coverage

Plot the catalog rate with one line per `result`. Beside it, show `up` per instance. Prometheus creates `up` for configured targets: `1` means its scrape succeeded and `0` means the scrape failed. A target removed from discovery can disappear from the query altogether. In production, compare reported targets with the number you expect rather than assuming that all reporting targets are all your targets.

```promql
sum by (result) (rate(orders_lookup_total{job="orders"}[5m]))
```

```promql
up{job="orders"}
```

### The Cost of One More Label

**Cardinality** is the number of distinct label combinations. Three outcome values on 20 replicas can produce 60 series for one business counter before you add any other dimensions. With the five configured finite boundaries, the HTTP histogram adds six bucket series per observed label combination, including the bucket for all observations. Each new tag combination makes the application retain more meter state and makes every scrape and query process more data.

This is the wrong place to record an order ID. The code compiles, which is why the mistake is easy to ship:

```java
package com.example.orders;

import io.micrometer.core.instrument.MeterRegistry;

public final class PerOrderCounter {
    private final MeterRegistry registry;

    public PerOrderCounter(MeterRegistry registry) {
        this.registry = registry;
    }

    public void record(String orderId) {
        registry.counter("orders.lookup.per_order", "order.id", orderId).increment(); // Wrong: one meter per ID.
    }
}
```

`OrderController` uses the right pattern: it registers three known outcomes and reuses those counters. Adding replicas still costs series, but a burst of new orders doesn't create new label values. Apply the same test to exception messages, full URLs, and customer IDs. Ask whether the set of possible values is small and controlled before promoting a value to a tag.

**Key points**
- Calculate counter rates per series before adding them across replicas.
- Merge histogram buckets before computing a percentile; use a configured bucket for a deadline.
- Read error and latency charts alongside traffic and scrape coverage.
- Keep identifiers and other unbounded values out of metric labels.

## What a Metrics Dashboard Is NOT

```mermaid
flowchart LR
    Symptom["Dashboard symptom"] --> Request["Need one request"]
    Request --> Detail["Trace or log"]
    Symptom --> Cause["Need a cause"]
    Cause --> Test["Test a hypothesis"]
    Symptom --> Page["Need to notify on-call"]
    Page --> Rule["Alert rule"]
```
1. **Dashboard symptom → Need one request → Trace or log:** If you need the details of one failed request, switch to a record that can retain them. The aggregate was designed to tell you how often requests fail.
2. **Dashboard symptom → Need a cause → Test a hypothesis:** If two lines move together, check whether changing or inspecting one component explains the other. A shared timestamp is a lead, not proof.
3. **Dashboard symptom → Need to notify on-call → Alert rule:** If a condition requires action without anyone watching, evaluate it on a schedule and send a notification. A chart only displays the condition.

### A Request History

A trace follows one request through instrumented operations; a log records a particular event. A histogram does neither. If a customer asks why order `ord-42` failed, a bucket can show whether failures were common at that time but cannot recover the customer's request. Use a trace or a suitable log for that detail rather than adding customer or order identifiers to the metrics.

### A Root-Cause Detector

An increase in `unavailable` tells you how the application classified the failure. It does not distinguish a broken catalog deployment from a network problem, or from a bad change to the caller's error handling. Use the measurement to narrow the scope, then check evidence at the boundary where you think the failure started. Don't rename a chart “Catalog Outage” if all it shows is the caller reporting unavailability.

### An Alert

An alert rule evaluates a condition without a person looking at the dashboard. Its design has to account for traffic: one failure out of two requests is 50 percent, but may warrant a different response than the same percentage at high volume. Decide separately what to do when there is no traffic or no scrape data. Neither condition is the same as an observed zero error rate.

**Key points**
- Use metrics for trends and scope; use request-level evidence for individual failures.
- Treat changes on the same timeline as evidence to investigate, not proof of a cause.
- Use an alert rule, not a dashboard tab, to notify an operator.

## Putting It All Together

Before relying on the dashboard during a release, give it a failure you understand. With both processes running, send one successful lookup and one unavailable lookup per iteration. This is a check of the measurement pipeline, not a load test or a benchmark.

```bash
for ((attempt = 1; attempt <= 90; attempt++)); do
  curl -sS -o /dev/null 'http://127.0.0.1:8080/orders/ord-42'
  curl -sS -o /dev/null 'http://127.0.0.1:8080/orders/ord-503'
  sleep 1
done
```

Wait for several scrapes. Prometheus needs multiple samples to calculate a rate, and it cannot recover changes that happened before the first sample of a new series. While the repeated requests dominate the query window, you should see both `found` and `unavailable` activity. The HTTP error percentage rises even if the responses still meet the deadline. When the loop stops, the five-minute window still contains earlier requests, so the charts need not drop immediately.

```mermaid
flowchart LR
    Check["Check scrape coverage"] --> Enough{"Expected targets reporting?"}
    Enough -->|No| Reach["Inspect target reachability"]
    Enough -->|Yes| Compare["Compare traffic and 5xx"]
    Compare --> Deadline["Check deadline and outcomes"]
    Deadline --> Evidence["Investigate the affected path"]
```
1. **Check scrape coverage → Expected targets reporting?:** Compare the targets reporting now with the application instances you expect. A percentage based on half the fleet may not represent the other half.
2. **Expected targets reporting? → Inspect target reachability, No branch:** Check target addresses and scrape errors before treating a blank or falling chart as a change in demand. You have a gap in the evidence.
3. **Expected targets reporting? → Compare traffic and 5xx, Yes branch:** Check whether the route is completing less work, returning more server errors, or both. A falling request rate can change the meaning of a rising percentage.
4. **Compare traffic and 5xx → Check deadline and outcomes:** Compare the deadline and catalog panels over the same interval. Fast `503` responses and a rising `unavailable` rate give you a different starting point from slow successful responses.
5. **Check deadline and outcomes → Investigate the affected path:** Take the implicated route, operation, and time range into the investigation. Check the catalog boundary if unavailability rises; if route traffic falls with no corresponding catalog activity, check whether requests are reaching the service at all.

Keep this first dashboard small enough to read under pressure. Add a breakdown when it changes the next action: a per-instance view can help during a partial rollout, for example, but it needn't be the default. The useful result is not a wall of charts. It's an operator who can distinguish a fast failure, a slow response, and a missing measurement without treating them as the same incident.

**Key points**
- Verify the pipeline with known successes and failures before trusting its charts.
- Check scrape coverage first, then traffic, errors, latency, and internal outcomes.
- Add a panel only when it helps someone choose what to investigate next.
