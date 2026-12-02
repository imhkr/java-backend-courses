# Grafana Dashboards

At 10:42, customers start waiting longer for `POST /checkout`. Your Java service still returns successful responses, and the dashboard’s average latency barely moves. The on-call engineer sees green and looks elsewhere.

The average answers the wrong question. Most checkouts still finish quickly, but some take much longer. You need to see the slow end of the distribution, how many requests the numbers represent, and whether the slowdown affects one instance or the whole service.

You rebuild the dashboard around those decisions. The top row shows request rate, failed-request share, and latency near the slow end. A second row breaks latency down by service instance, meaning one running copy of the application. All panels use the same time range.

During the next slowdown, the service-wide latency panel tells you there is a problem. The instance panel shows where it is concentrated. The traffic panel tells you whether you are looking at a sustained pattern or a handful of requests. None of the panels tells you why the requests are slow, but together they tell you where to investigate.

**A Grafana dashboard is a saved set of panels that query data sources and display the results so you can answer operational questions over a chosen time range.**

## Start With the Decision

A panel is one display on a dashboard, such as a time-series plot or a single number. A data source is a configured connection Grafana uses to query another system. Here, Prometheus is the data source: it periodically collects numerical measurements from the Java application and answers queries about them. Grafana does not collect those measurements by opening the dashboard.

A time series is a sequence of timestamped values for one metric name and one set of labels. Labels are key-value attributes, such as `job="checkout"`. In this example, `job` identifies the group of targets Prometheus collects from, and `instance` identifies a particular target in that group. The service-wide panels combine instances; the diagnostic panel keeps them separate. That choice matters more than the chart colors.

```mermaid
flowchart TD
    A["Checkout slowdown"]
    A --> B["Request rate"]
    A --> C["Failed-request share"]
    A --> D["Service latency p95"]
    D -->|p95 rises| E["Instance latency p95"]
    D --> F
    B --> F["Choose the next investigation"]
    C --> F
    E --> F
```

1. **Checkout slowdown** is the reported symptom. It sends you to three service-wide measurements rather than to a conclusion about the cause.
2. **Request rate** measures completed requests per second. It tells you how much traffic the other panels are summarizing and feeds **Choose the next investigation**.
3. **Failed-request share** measures the fraction of completed requests that failed. It distinguishes a slow-but-successful period from one with visible failures and feeds **Choose the next investigation**.
4. **Service latency p95** estimates the duration at or below which 95% of requests finished. If it rises, go to **Instance latency p95** to see whether the rise appears across instances.
5. **Instance latency p95** keeps each instance separate. It feeds **Choose the next investigation** by showing whether to start with a particular instance or look for something shared.
6. **Choose the next investigation** uses all three signals. A single slow instance under steady traffic suggests a narrower starting point than rising latency and failures across the service. Neither pattern proves a cause.

Put request rate next to every percentile you expect someone to act on. A p95 estimated from a few requests is still a number, but it does not carry the same weight as a sustained change under steady traffic. Also, p95 does not describe the worst request: a problem affecting fewer than 5% of requests can be hard to see there. Choose the percentile according to what you need to notice, not because a larger number sounds more precise.

Give each panel a title that states its scope and unit: `Checkout attempts per second`, `Checkout failure share`, and `Checkout duration p95 (service)`. The example will count application attempts, not all traffic to the HTTP endpoint. That distinction belongs in the dashboard description so the operator does not mistake one population for the other.

**Key points**
- Put traffic, failure share, and latency together so each panel has context.
- Use a service view to establish scope and an instance view to find where to start.
- Name the population you measure; “checkout attempts” is not the same as “all HTTP requests.”

## Build the Checkout Dashboard

A counter is a cumulative count that normally rises until its process restarts. A histogram counts observations in duration buckets, so you can estimate percentiles after combining observations across instances. Micrometer, the Java metrics library used here, records checkout duration with a `Timer`. Its observation count also gives us the number of attempts, so a separate counter is not needed.

Use the web MVC and Actuator starters and Micrometer’s Prometheus registry in an existing Boot project. Actuator provides the management endpoint that exposes measurements for collection. The snippets assume your project already manages dependency versions through Spring Boot.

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
        <groupId>io.micrometer</groupId>
        <artifactId>micrometer-registry-prometheus</artifactId>
    </dependency>
</dependencies>
```

This controller is a runnable stand-in for checkout. It accepts a positive quantity, throws for a nonpositive quantity, and records how long the controller body takes in either case. The two possible `outcome` labels are registered once in the constructor. This metric excludes request binding failures, work before the controller runs, and response serialization after it returns.

```java
package com.example.checkout;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class CheckoutController {

    private final MeterRegistry registry;
    private final Timer successTimer;
    private final Timer failureTimer;

    public CheckoutController(MeterRegistry registry) {
        this.registry = registry;
        this.successTimer = registerTimer(registry, "success");
        this.failureTimer = registerTimer(registry, "failure");
    }

    @PostMapping("/checkout")
    public String checkout(@RequestParam("quantity") int quantity) {
        Timer.Sample sample = Timer.start(registry);
        Timer outcomeTimer = failureTimer;
        try {
            if (quantity < 1) {
                throw new ResponseStatusException(
                        HttpStatus.BAD_REQUEST, "Quantity must be positive");
            }
            outcomeTimer = successTimer;
            return "accepted";
        } finally {
            sample.stop(outcomeTimer); // Record one completed attempt.
        }
    }

    private static Timer registerTimer(MeterRegistry registry, String outcome) {
        return Timer.builder("checkout.processing")
                .description("Duration of a checkout controller attempt")
                .tag("outcome", outcome)
                .publishPercentileHistogram()
                .register(registry);
    }
}
```

```yaml
management:
  endpoints:
    web:
      exposure:
        include:
          - health
          - prometheus
```

The setting goes in `application.yml`. It exposes Actuator’s Prometheus endpoint over HTTP; it does not add authentication. Run the example on a trusted local network or loopback. In production, restrict access to the scraper and authorized operators rather than opening the management endpoint to customers.

```yaml
global:
  scrape_interval: 15s
scrape_configs:
  - job_name: checkout
    metrics_path: /actuator/prometheus
    static_configs:
      - targets:
          - localhost:8080
```

Save this configuration as `prometheus.yml` for a Prometheus process running on the same host as the application. A scrape is one collection request to a target. If either component runs in a container, replace `localhost` with an address reachable from Prometheus; `localhost` inside that container means the container itself.

```bash
curl --fail --request POST 'http://localhost:8080/checkout?quantity=2'
curl --request POST 'http://localhost:8080/checkout?quantity=0'
curl --fail --silent http://localhost:8080/actuator/prometheus \
  | grep '^checkout_processing_seconds_'
```

The first two commands populate both outcomes. The last command checks the series exported by the application, not what Prometheus has already collected. In Grafana, configure a Prometheus data source using the URL reachable from the Grafana server. Create time-series panels using the queries below. Generate attempts across several scrapes if you want to see useful curves; two requests establish the metric names, not a meaningful percentile.

```mermaid
flowchart LR
    A["Checkout controller"] --> B["Outcome timers"]
    B --> C["Prometheus endpoint"]
    C --> D["Prometheus data source"]
    D --> E["Grafana panels"]
```

1. **Checkout controller** finishes an attempt and selects the timer for its outcome.
2. **Outcome timers** retain the measurements. Their shared name and distinct `outcome` labels distinguish successful attempts from failed ones.
3. **Prometheus endpoint** exposes cumulative counts and histogram buckets. The arrow shows the direction the data travels; Prometheus initiates the scrape.
4. **Prometheus data source** lets Grafana query the stored samples. Grafana does not need a connection to the Java app.
5. **Grafana panels** display query results. Each query chooses which labels to combine and which to keep.

PromQL is Prometheus’s query language. In the next query, `rate` estimates a per-second increase for each counter over the preceding five minutes and accounts for counter resets. `sum` then combines the rates across instances and outcomes. Set the panel unit to requests per second.

```promql
sum(rate(checkout_processing_seconds_count{job="checkout"}[5m]))
```

For failure share, divide the failed-attempt rate by the total-attempt rate. Keep this as a ratio from zero to one and select Grafana’s percent unit for that input scale. No traffic means there is no meaningful share; do not turn a zero denominator into a healthy zero. In this demo, invalid quantities count as failures. On a real dashboard, decide whether customer mistakes and server failures belong in the same measurement and label the panel accordingly.

```promql
sum(rate(checkout_processing_seconds_count{
  job="checkout", outcome="failure"
}[5m]))
/
sum(rate(checkout_processing_seconds_count{job="checkout"}[5m]))
```

For service p95, use `histogram_quantile`. The `le` label is the inclusive upper bound of a histogram bucket, in seconds. Keep `le` when adding bucket rates together; otherwise Prometheus cannot tell which duration each count belongs to. Use the same query for instance p95 but group by `(instance, le)` instead of `(le)`, and use `instance` in the legend. Set both latency panels to seconds.

```promql
histogram_quantile(
  0.95,
  sum by (le) (
    rate(checkout_processing_seconds_bucket{job="checkout"}[5m])
  )
)
```

**Key points**
- Register a small, fixed set of meter labels and count each attempt exactly once.
- Calculate rates before summing counters from processes that can restart independently.
- Keep `le` for a classic histogram percentile and set panel units to match the query values.

## Under the Hood

Follow one checkout attempt and one dashboard refresh. They are separate events: a request updates in-process measurements; a scrape copies measurements into Prometheus; a dashboard query reads what Prometheus has already stored. Knowing which event did not happen tells you where to debug a blank panel.

```mermaid
sequenceDiagram
    participant App as Checkout
    participant Registry as Registry
    participant Actuator as Actuator Prometheus endpoint
    participant Prom as Prometheus
    participant Graf as Grafana server
    participant Web as Browser
    App->>Registry: Record completed attempt
    Prom->>Actuator: GET /actuator/prometheus
    Actuator->>Registry: Render metrics via scrape()
    Registry-->>Actuator: Metrics exposition
    Actuator-->>Prom: HTTP response with counts and buckets
    Web->>Graf: Request panel data
    Graf->>Prom: Query range
    Prom-->>Graf: Evaluated time series
    Graf-->>Web: Panel data frames
```

1. **Checkout** records a completed attempt in **Registry**. Request processing does not make a network call to publish the measurement.
2. **Prometheus** starts a scrape on its own schedule. It reaches **Registry** through the Actuator HTTP endpoint, not by calling the checkout controller.
3. **Registry** supplies counts and buckets through that endpoint. **Prometheus** parses the exposition and stores timestamped samples under the metric names and labels.
4. **Browser** asks **Grafana server** for panel data using the selected range and the panel’s query.
5. **Grafana server** sends a range query to **Prometheus**, asking for results at regularly spaced evaluation timestamps.
6. **Prometheus** evaluates the expression against its stored samples and returns the resulting series to **Grafana server**.
7. **Grafana server** returns panel data frames, which organize values into fields such as timestamps and numbers. **Browser** plots those values instead of calling the checkout service.

At startup, Spring Boot configures a `PrometheusMeterRegistry`, an implementation of Micrometer’s `MeterRegistry`, and Actuator exposes the scrape endpoint because you included `prometheus` in the configuration. When Spring creates `CheckoutController`, `Timer.Builder.register` looks up or creates a meter with the given name and tags. Micrometer represents a meter’s identity with a `Meter.Id`; the two outcome values give the timers distinct identities. Histogram recording is enabled for both before the application receives a checkout request.

At request time, a servlet request thread runs the controller. `Timer.start(registry)` takes a start reading from the registry’s clock. `Timer.Sample.stop` takes the elapsed time and records it in the chosen `Timer`. The timer updates local measurements, including the count, total duration, and histogram data. It does not keep a list of individual requests for Grafana. The `finally` block runs before the controller returns or its exception is handled by the web stack. This is why the metric describes the controller body rather than the full HTTP exchange.

At scrape time, a different HTTP request reaches Actuator. The endpoint calls `PrometheusMeterRegistry.scrape` to render the registry’s metrics. For this classic histogram, each `_bucket` series is a cumulative count of durations at or below one `le` threshold. A sufficiently fast request therefore contributes to several buckets, not just one. The `+Inf` bucket counts all observations. The `_count` and `_sum` series expose the number of observations and their total duration. Prometheus uses these cumulative values to calculate changes later, so it does not need an export for every request.

Prometheus schedules scrapes per target, separately from query execution. It attaches target labels such as `job` and `instance` and appends samples to its time-series database. Under ordinary collection, the sample timestamp reflects the scrape, not the completion time of an individual checkout. A request that finishes just after a scrape can affect the next sample but cannot change the sample Prometheus already stored.

At dashboard refresh, the browser requests panel data from Grafana. The Grafana server’s Prometheus data source sends a range request to `/api/v1/query_range` for these time-series panels. That request has a start, an end, and a step. The step is the spacing between expression evaluations. At every evaluation timestamp, `rate(...[5m])` looks back five minutes from that timestamp. A 30-second step does not turn the five-minute calculation into a 30-second calculation. Neighboring results can use many of the same samples, which is one reason a line can stay elevated after traffic recovers.

For the p95 panel, Prometheus first computes the rate of change of each bucket counter. It then adds rates from matching bucket bounds across all outcomes and instances. Finally, `histogram_quantile` estimates the percentile by interpolating within a finite bucket. If the percentile falls in the `+Inf` bucket, it returns the upper bound of the highest finite bucket. If the histogram has zero observations, it returns `NaN`. The estimate is limited by the bucket layout. More display decimals or a smaller query step cannot recover exact request durations that were never stored.

### See It Yourself

Inspect the output at each boundary. Use the application endpoint to confirm the histogram exists, then ask Prometheus to evaluate the throughput expression over its stored samples. An empty rate result does not prove the counters are absent: `rate` needs at least two samples per series in its lookback window. The range request below generates an absolute time range ending now. `date +%s` is supported by the shell environments used for this example.

```bash
curl --fail --silent http://localhost:8080/actuator/prometheus \
  | grep '^checkout_processing_seconds_bucket'

finish=$(date +%s)
start=$((finish - 600))
curl --fail --silent --get http://localhost:9090/api/v1/query_range \
  --data-urlencode 'query=sum(rate(checkout_processing_seconds_count{job="checkout"}[5m]))' \
  --data-urlencode "start=${start}" \
  --data-urlencode "end=${finish}" \
  --data-urlencode 'step=30s'
```

Open the panel inspector in Grafana and check the **Query** and **Data** tabs. Compare the query and its time bounds with your direct request. If Prometheus has results but the panel does not, inspect the resolved label filters and the returned data before changing Java code. If Prometheus has no counter samples, check `up{job="checkout"}`. A value of `0` means the last scrape failed; an absent series does not mean the target is healthy.

**Key points**
- Request recording, scraping, query evaluation, and rendering happen on separate schedules.
- The scrape interval controls when new samples arrive; the query step controls when expressions are evaluated.
- Diagnose from the application endpoint to Prometheus to the Grafana panel, in that order.

## Design for Incident Load

A dashboard that is quick for one developer over fifteen minutes can be expensive for a team over two days. Each additional bucket, outcome, and instance adds series for the percentile query to read. Longer ranges and smaller steps ask Prometheus for more evaluations. Frequent auto-refresh repeats the work, often just when several operators open the same dashboard.

Cardinality is the number of distinct series created by a metric’s label combinations. The demo has two `outcome` values per instance. Adding a label that carries a different order ID for every checkout turns every order into a separate group of histogram series. The application pays to retain meters, Prometheus pays to ingest them, and the dashboard pays to read them. An operator who needs one order should look in a trace or a log, not select that order from a metric legend.

```mermaid
flowchart TD
    A["Slow dashboard"]
    A --> B["Inspect the query"]
    B --> C["Wide time range"]
    B --> D["Many returned series"]
    B --> E["Large input series set"]
    C --> F["Shorter range or larger step"]
    D --> G["Filter the instance panel"]
    E --> H["Remove unbounded labels"]
```

1. **Slow dashboard** is the symptom. Go to **Inspect the query** before assuming that rendering or the data source is at fault.
2. **Inspect the query** means checking the time range, step, matchers, and result shape. A **Wide time range** increases the interval to read and evaluate. **Many returned series** can overwhelm the plot. A **Large input series set** can make the query expensive even when only one service-wide line comes back.
3. For a **Wide time range**, try **Shorter range or larger step**. A shorter range reads less history. A larger step requests fewer evaluation points but also gives up visual detail.
4. For **Many returned series**, **Filter the instance panel** so an operator can examine a subset. Keep the service overview aggregated rather than expecting readers to interpret dozens of lines.
5. For a **Large input series set**, **Remove unbounded labels** at instrumentation time. Hiding legend entries or aggregating them away cannot undo the cost of storing and reading those inputs.

The following helper is deliberately not wired into the example. If used instead of the existing checkout instrumentation, every distinct `orderId` creates a new timer identity, and histogram publication multiplies the series for each timer. If wired alongside the existing timers, the Prometheus registry rejects the registrations because meters with the same name must use the same tag keys.

```java
package com.example.checkout;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import java.time.Duration;

public final class OrderIdCheckoutMetrics {

    private final MeterRegistry registry;

    public OrderIdCheckoutMetrics(MeterRegistry registry) {
        this.registry = registry;
    }

    public void record(String orderId, Duration duration) {
        Timer.builder("checkout.processing")
                .tag("order_id", orderId) // Wrong: a new identity for each order.
                .publishPercentileHistogram()
                .register(registry)
                .record(duration);
    }
}
```

Use a fixed set of timers instead. This helper illustrates the same design the controller already uses; substitute it for the controller’s timer registration if you want to separate measurement from HTTP handling. Do not install both as separate instrumentation for the same attempt.

```java
package com.example.checkout;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import java.time.Duration;

public final class OutcomeCheckoutMetrics {

    private final Timer success;
    private final Timer failure;

    public OutcomeCheckoutMetrics(MeterRegistry registry) {
        this.success = timer(registry, "success");
        this.failure = timer(registry, "failure");
    }

    public void record(boolean accepted, Duration duration) {
        Timer timer = accepted ? success : failure; // Right: reuse one of two timers.
        timer.record(duration);
    }

    private static Timer timer(MeterRegistry registry, String outcome) {
        return Timer.builder("checkout.processing")
                .tag("outcome", outcome)
                .publishPercentileHistogram()
                .register(registry);
    }
}
```

There is also a query-side trap: averaging instance percentiles. Here the wrong query weights two instances equally even if one handles far more requests. More fundamentally, even a traffic-weighted average of p95 values cannot reconstruct the pooled distribution. The right query combines the observations by bucket first, then estimates one percentile.

```promql
# Wrong: average of instance percentiles, not the service percentile.
avg(
  histogram_quantile(
    0.95,
    sum by (instance, le) (
      rate(checkout_processing_seconds_bucket{job="checkout"}[5m])
    )
  )
)
```

```promql
# Right: combine bucket rates before computing the percentile.
histogram_quantile(
  0.95,
  sum by (le) (
    rate(checkout_processing_seconds_bucket{job="checkout"}[5m])
  )
)
```

Only combine histograms that measure the same operation with compatible bucket boundaries. If a rollout changes the boundary layout, verify what the query combines during that rollout. A bucket present in only part of the fleet cannot represent the whole fleet at that boundary. Avoid changing the bucket layout and the meaning of the metric under an existing dashboard without coordinating the transition.

Start with a short default range and a refresh interval that makes sense for the scrape schedule. Refreshing every second when you scrape every 15 seconds rarely brings in an additional sample. Keep a longer view available for comparison, but avoid making it the default for the instance breakdown. If a shared query remains expensive, consider a Prometheus recording rule, which evaluates an expression on a schedule and stores the result as a new series. That shifts repeated read work into periodic evaluation and extra storage; it does not reduce the cost of collecting the raw metrics.

**Key points**
- Reduce series at the instrument when possible; hiding series in Grafana saves no ingestion work.
- Combine compatible histogram buckets before computing a service percentile.
- Tune range, evaluation step, and refresh interval before reaching for a recording rule.

## What Grafana Dashboards Are NOT

```mermaid
flowchart LR
    A["Dashboard observation"]
    A --> B["Source evidence"]
    A --> C["Independent alert rule"]
    A --> D["Cause investigation"]
```

1. **Dashboard observation** is something you can see in a panel, such as rising p95. Decide which question remains unanswered before choosing a next step.
2. Go to **Source evidence** when you need to establish what was collected or recover more detail than the plotted metric contains.
3. Use an **Independent alert rule** when you need evaluation and notification without an operator watching the dashboard.
4. Start a **Cause investigation** when you need to explain the rise, rather than just locate it in time or across instances.

### Not the source of the measurements

A dashboard can filter, aggregate, or display existing data. It cannot recover a label that was never recorded, an attempt that was never timed, or a scrape from a period when the target was unreachable. Filling a gap with zero makes a statement the source might not support. Preserve the difference between no data, a scrape failure, and a measured zero.

### Not an alert rule

A threshold color is a display choice. It is not a notification, and a closed browser will not keep refreshing the panel. If someone must be notified, an alert rule needs its own evaluation schedule and behavior for missing data. Use the dashboard to inspect the same signals after notification, not as a substitute for evaluating them.

### Not proof of a cause

If latency climbs for one instance, you know where to start. You do not yet know whether the cause is a slow dependency, resource contention, or something else. Use the instance and the time window to narrow the evidence you gather. Conversely, a healthy-looking service p95 does not disprove a customer’s report about a single request.

**Key points**
- Preserve missing data instead of displaying it as recovery.
- Treat panel thresholds and alert evaluation as separate decisions.
- Use dashboard observations to narrow the investigation, not close it.

## Putting It All Together

Set up the first row so you can answer three questions without scrolling: how much work, how many failures, and how slow? Place the instance p95 panel below and keep its time axis aligned with the service p95 panel. Add a short dashboard description: “Measures completed checkout controller attempts, including rejected quantities. Uses five-minute rate windows. Does not measure end-to-end HTTP duration.” That description prevents a future reader from treating a measurement choice as a bug.

```mermaid
flowchart TD
    A["Open the checkout dashboard"] --> B["Choose the incident time range"]
    B --> C["Check traffic and failures"]
    C --> D["Compare service and instance p95"]
    D --> E["One instance stands out"]
    D --> F["Several instances move together"]
    D --> G["Not enough data"]
    E --> H["Inspect that instance"]
    F --> I["Inspect shared dependencies"]
    G --> J["Verify scrapes and attempt counts"]
```

1. **Open the checkout dashboard** to start with the same population and signals your team uses during an incident.
2. **Choose the incident time range** so you can see the reported slowdown and some time before it for comparison.
3. **Check traffic and failures** to establish whether the period has enough completed attempts to interpret and whether failures rose with latency.
4. **Compare service and instance p95** over that same interval. The service panel describes the combined request population; the instance panel shows how the estimates differ across targets.
5. If **One instance stands out**, **Inspect that instance** first. Use its identity and the time range to narrow your search.
6. If **Several instances move together**, **Inspect shared dependencies** as a starting point. The pattern narrows the search but does not rule out a coordinated change in the application.
7. If there is **Not enough data**, **Verify scrapes and attempt counts**. A target that cannot be scraped and a healthy target with no attempts require different responses.

Before sharing the dashboard, run through three cases. First, send successful and rejected checkouts and confirm that the request and failure panels move in the expected directions. Second, stop sending attempts while leaving the application up: once earlier traffic leaves the rate window, throughput should settle to zero, but the failure ratio and percentile do not describe any new requests. Third, stop the local application and verify that Prometheus reports the failed scrape; do not expect every five-minute panel to go blank at the same instant. Its expression can still have earlier samples in the window.

Finally, export the dashboard definition from Grafana and review it as code. Check that the queries select the intended job, that the data source reference works in the destination environment, and that units, time ranges, and legends survive import. A dashboard change can silently redefine “failure” or switch from controller time to total HTTP time without changing the title. Review those semantic changes with the same care as an application interface.

**Key points**
- Align the overview and diagnosis panels on the same time range and request population.
- Test traffic, idle periods, and scrape failures before relying on the dashboard.
- Review metric scope, queries, units, and data source references when dashboard definitions change.
