# Prometheus and PromQL

At lunch, checkout starts returning `503 Service Unavailable`. The application runs on two replicas, meaning two copies of the same service handle traffic. Both are still answering requests. You find errors in the logs, but you can't tell whether one replica is failing most of its requests or both are failing a few.

You add two measurements to each replica: how many checkout attempts finished and how long they took. Each number makes sense on its own. Comparing them is harder. One replica restarted ten minutes ago, so its count is lower even though it now handles more traffic.

Instead of comparing totals, you collect the measurements every 15 seconds. Each measurement gets a timestamp. The sequence of values for one named measurement and one set of identifying details is a *time series*. You can now ask how fast each count changed over the same five minutes.

The difference matters during the incident. You can calculate the fraction of attempts that failed across the fleet, then split the calculation by replica. You can also tell the difference between a replica reporting zero failures and a replica that stopped reporting altogether.

**Prometheus collects and stores measurements as time series, and PromQL is the language for selecting, calculating with, and combining those series.**

## From Samples to Questions

Start with the question you would act on: “What fraction of checkout attempts ended in an error over the last five minutes?” To answer it, you need two quantities from the same population and time window: the number of errors and the number of attempts. A raw total since process startup answers neither.

A *counter* is a measurement that increases as events happen and can reset when the process restarts. The checkout application records separate counts for successful and failed attempts. Prometheus periodically fetches those counts over HTTP. One fetch is called a *scrape*. It sees snapshots of the counters, not individual checkout requests.

```mermaid
flowchart LR
    A["Checkout attempt"] --> B["In-process timer"]
    B --> C["Metrics endpoint"]
    C --> D["Prometheus scrape"]
    D --> E["Stored time series"]
    E --> F["PromQL result"]
```

1. A **Checkout attempt** finishes with an outcome. That outcome determines which **In-process timer** records the elapsed time.
2. The **In-process timer** holds a count and duration measurements. The **Metrics endpoint** renders those measurements as text when asked.
3. A **Prometheus scrape** fetches the **Metrics endpoint**. Checkout requests do not contact Prometheus.
4. Prometheus associates the measurements with the source that served the scrape and appends them to **Stored time series**.
5. A query reads the **Stored time series** and produces a **PromQL result**, without sending requests to checkout.

A *label* is a named string attached to a series. The application supplies `outcome`, with values `success` and `error`. Prometheus supplies `job`, which identifies a group of targets to scrape, and `instance`, which identifies an individual target within the job. A *target* is an endpoint Prometheus is configured to scrape. The metric name and the full set of labels identify the series. Two replicas reporting the same metric and outcome still have separate series because their `instance` labels differ.

A *selector* names the series to read. The expressions inside braces are *label matchers*: conditions on the label values. This selector asks for the latest eligible error count at the query's evaluation time, separately for each matching instance:

```promql
checkout_duration_seconds_count{job="checkout", outcome="error"}
```

The result is an *instant vector*: at most one sample per matching series at that evaluation time. It is useful for checking that the metric exists and that it has the labels you expect. It is not an error rate. An instant selector can also return a sample collected before the evaluation time; the time on your chart does not tell you exactly when the scrape happened.

Add `[5m]` to select a window of samples instead of one sample per series:

```promql
checkout_duration_seconds_count{job="checkout", outcome="error"}[5m]
```

This is a *range vector*: a set of series, each with its samples from the preceding five minutes. A function such as `rate` reduces each series in that window to one value. To draw a chart, Prometheus evaluates an expression at a sequence of timestamps. The chart's *step*, the spacing between evaluation times, is separate from both the five-minute window inside the expression and the 15-second scrape interval.

**Key points**
- A scrape collects snapshots of measurements, not records of requests.
- A metric name and its full label set identify one series.
- The scrape interval, query window, and chart step control different things.

## Scrape a Java Checkout Service

Build a small checkout application that returns `204 No Content` on success and `503 Service Unavailable` on a simulated error. It records one timing per finished controller call. The lab runs Java and Prometheus on the same host. Both listen on `127.0.0.1`, using different ports. You need Java 25, Maven, and the `prometheus` and `promtool` binaries on your path.

```mermaid
flowchart LR
    A["Traffic script"] --> B["Checkout on port 8080"]
    C["Prometheus on port 9090"] --> D["Metrics on port 8080"]
    E["Query client"] --> C
```

1. The **Traffic script** sends checkout requests to **Checkout on port 8080**, exercising both outcomes.
2. **Prometheus on port 9090** independently fetches **Metrics on port 8080**. Both Java endpoints share the application listener, but the requests serve different purposes.
3. The **Query client** asks **Prometheus on port 9090** for stored measurements. It does not call the Java application.

Use this `pom.xml`. Spring Boot manages the Micrometer version; you do not need to pick another one in the application.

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
    <artifactId>checkout-metrics</artifactId>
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

Place `CheckoutApplication.java` and `CheckoutController.java` in `src/main/java/com/example/checkout`.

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

A Micrometer `Timer` records how many durations it has seen and their total. Here it also records a *classic histogram*: a set of cumulative bucket counts with configured upper bounds. A duration of 80 ms counts toward the 100 ms bucket and every larger bucket, but not the 50 ms bucket. Set the boundaries where you expect to make decisions. This lab puts one at 250 ms so that answering “how many finished within 250 ms?” does not require estimating from nearby buckets.

```java
package com.example.checkout;

import java.time.Duration;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class CheckoutController {

    private final MeterRegistry registry;
    private final Timer successTimer;
    private final Timer errorTimer;

    public CheckoutController(MeterRegistry registry) {
        this.registry = registry;
        this.successTimer = checkoutTimer(registry, "success");
        this.errorTimer = checkoutTimer(registry, "error");
    }

    @PostMapping("/checkout")
    public ResponseEntity<Void> checkout(
            @RequestParam(name = "simulateError", defaultValue = "false")
            boolean simulateError) {
        Timer.Sample sample = Timer.start(registry);
        Timer outcomeTimer = errorTimer;
        try {
            Thread.sleep(Duration.ofMillis(simulateError ? 320 : 40)); // Lab only.
            if (simulateError) {
                return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).build();
            }
            ResponseEntity<Void> response = ResponseEntity.noContent().build();
            outcomeTimer = successTimer;
            return response;
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).build();
        } finally {
            sample.stop(outcomeTimer); // Record once, when the outcome is known.
        }
    }

    private static Timer checkoutTimer(MeterRegistry registry, String outcome) {
        return Timer.builder("checkout.duration")
                .tag("outcome", outcome)
                .serviceLevelObjectives(
                        Duration.ofMillis(50),
                        Duration.ofMillis(100),
                        Duration.ofMillis(250),
                        Duration.ofMillis(500),
                        Duration.ofSeconds(1))
                .register(registry);
    }
}
```

The timer covers controller work between `start` and `stop`. It does not measure time waiting to enter the controller, time spent in a reverse proxy, or time until the caller receives the response. The sleep deliberately keeps a request thread occupied to simulate elapsed time. It is not an implementation technique for checkout.

In `src/main/resources/application.yml`, expose the scrape endpoint and bind the lab application to loopback:

```yaml
server:
  address: 127.0.0.1
  port: 8080
management:
  endpoints:
    web:
      exposure:
        include: [health, prometheus]
```

Save this `prometheus.yml` in the project root. Prometheus will use the target address as the default `instance` label in this setup.

```yaml
global:
  scrape_interval: 15s
  scrape_timeout: 5s

scrape_configs:
  - job_name: checkout
    metrics_path: /actuator/prometheus
    static_configs:
      - targets: ["127.0.0.1:8080"]
```

Start the app in one terminal:

```bash
mvn spring-boot:run
```

Check the configuration and start Prometheus in another:

```bash
promtool check config prometheus.yml
prometheus --config.file=prometheus.yml \
  --storage.tsdb.path=./prometheus-data \
  --web.listen-address=127.0.0.1:9090
```

Use a third terminal to generate a little over five minutes of traffic. Every tenth attempt takes the simulated error path. A query window that straddles the start or end of the script need not report exactly 10%.

```bash
for attempt in {1..330}; do
  if (( attempt % 10 == 0 )); then
    curl -sS -o /dev/null -X POST \
      'http://127.0.0.1:8080/checkout?simulateError=true'
  else
    curl -fsS -o /dev/null -X POST http://127.0.0.1:8080/checkout
  fi
  sleep 1
done
```

**Key points**
- Register a timer for each allowed outcome at startup so the series need not wait for a first failure.
- Time the operation you mean to discuss; controller time is not client-observed latency.
- Put histogram boundaries at thresholds you need to measure directly.

## Under the Hood

There are three independent activities: Java request handling, collection by Prometheus, and query evaluation. They run on different schedules. Understanding where they meet explains why a request can finish successfully while the metric you query is still unchanged.

```mermaid
sequenceDiagram
    participant App as Java app
    participant EP as Endpoint
    participant Scr as Scraper
    participant DB as TSDB
    participant Eng as Query engine
    App->>App: Stop sample and record
    Scr->>EP: GET metrics
    EP->>App: Scrape registry
    App-->>EP: Rendered measurements
    EP-->>Scr: HTTP response
    Scr->>DB: Append target samples on success, record up for the scrape result
    Note over Eng: An instant query uses one evaluation time, a range query uses step times
    Eng->>DB: Select matching series over the required interval
    DB-->>Eng: Return series with sample iterators
    Eng->>Eng: Evaluate PromQL at the requested time or steps
```

1. The **Java app** stops the timer sample on the checkout request thread. This updates local measurement state without a network call.
2. On its own interval, the **Scraper** sends an HTTP `GET` to the **Endpoint**. It fetches the current measurements, not a buffer of completed requests.
3. The **Endpoint** asks the registry in the **Java app** to expose its registered meters in the selected response format.
4. The **Java app** returns rendered measurements to the **Endpoint**. The rendering includes each timer's name, application labels, and current values.
5. The **Endpoint** sends the HTTP response to the **Scraper**. The scraper can now parse and label the measurements.
6. On success, the **Scraper** appends the accepted target samples to the **TSDB**, the time-series database. Prometheus records `up` separately as a scrape result for the target: `1` on success and `0` on failure.
7. When a query arrives, the **Query engine** determines the samples it needs from the evaluation time or range of step times and the expression's selectors. Querying does not force a fresh scrape.
8. The **Query engine** asks the **TSDB** for series matching the metric name and label conditions over the needed time interval.
9. The **TSDB** returns access to the samples through iterators, which let the engine read the values in time order.
10. The **Query engine** applies the PromQL functions and aggregations and produces the result.

### Startup: register instruments and schedule collection

On Java startup, `SpringApplication.run` creates the application context. The Actuator and Prometheus registry dependencies allow Boot to configure Micrometer's `PrometheusMeterRegistry` and Actuator's `PrometheusScrapeEndpoint`. The controller receives a `MeterRegistry` in its constructor. Each `Timer.builder(...).register(registry)` call establishes a meter identity in the registry: the same measurement name, but a different `outcome` tag. This is where the example fixes the number of outcomes and the bucket layout. A checkout request does not discover a set of tags and create a new meter.

Prometheus reads the scrape configuration at startup. Its `scrape.Manager` manages the targets for the job. A per-target scrape loop runs in a goroutine, a Go unit of concurrent execution. This lets Prometheus collect from one target without waiting for another target's HTTP response before beginning its own work. In this lab, each target gets a 15-second interval and a five-second limit on a scrape.

### At runtime: record locally, collect later

Spring MVC's `DispatcherServlet` routes a checkout request to the controller. `Timer.start(registry)` captures a start time from the registry's clock. `Timer.Sample.stop` uses the elapsed time to record into the chosen `Timer`. The meter updates the total count, total duration, and histogram state. It does not keep one row per checkout. Concurrent requests continue to update meters while a separate servlet request serves a scrape; a scrape is not a transaction across all the application's meters.

When the scrape request arrives, `PrometheusScrapeEndpoint` uses the registry's `scrape` operation to render the measurements. The Micrometer name `checkout.duration` becomes the Prometheus timer family `checkout_duration_seconds`. The `_count` series counts observations, `_sum` adds their durations in seconds, and `_bucket` gives one cumulative count per upper bound. The bound is the `le` label, short for “less than or equal to.” The `+Inf` bucket includes every recorded observation, including durations above the largest finite boundary.

The scrape loop reads the response, parses the measurements, and attaches target labels. The application does not supply timestamps for these measurements, so Prometheus assigns the scrape timestamp. Prometheus records `up=1` for a successful scrape and `up=0` for a failed scrape. `up` is a *gauge*, a measurement whose value can go either up or down. Unlike the checkout counter, it represents a state at the time of collection.

### Storage and query execution

Prometheus writes samples through the `storage.Appender` interface. The local database, `tsdb.DB`, keeps recent data in its mutable *head* and uses a *write-ahead log*, or WAL, to recover recent writes after a restart. It stores samples in compressed sequences called *chunks*. Older data is compacted into on-disk blocks with indexes. This design makes appending new observations and scanning selected time windows practical without keeping a separate file for every label combination.

For an instant query, `promql.Engine` evaluates an expression at one time. It gets a time-bounded view of storage through `storage.Queryable` and a `Querier`. Storage uses its label indexes to narrow down the matching series and reads their samples. For a raw instant selector, the engine looks back for a recent sample, by default up to five minutes, without returning a sample that has been marked stale. A stale marker indicates that a previously present series has stopped being reported. A selector with `[5m]` instead supplies the actual usable samples in that explicit window to the function that consumes it.

In `sum by (job) (rate(...[5m]))`, the engine first computes a rate from each matching series. It then groups the resulting values by `job` and adds them. The order is part of the meaning: by the time the sum discards `instance` and `outcome`, `rate` has already accounted for the resets it can detect in each input series.

### See It Yourself

Read the endpoint and then ask Prometheus for the ingested counts:

```bash
curl -fsS http://127.0.0.1:8080/actuator/prometheus \
  | grep '^checkout_duration_seconds_'

curl -fsS -G http://127.0.0.1:9090/api/v1/query \
  --data-urlencode 'query=checkout_duration_seconds_count{job="checkout"}'
```

The first command shows the registry's current measurements. The second shows the most recent eligible samples stored by Prometheus, with `job` and `instance` attached. After the traffic script stops, send one more checkout request and repeat both commands. If that request finishes between scrapes, the endpoint's count increases before the query's count does. Repeat after the next successful scrape to see the stored count catch up.

**Key points**
- Java records locally; Prometheus collects asynchronously; PromQL reads stored samples.
- The endpoint exposes counts and buckets, not one measurement event per request.
- Target labels are attached during scraping, and the query engine uses them to select and group series.

## Ask Questions in PromQL

Keep diagnosis in this order: establish how much traffic the service handled, estimate how much of it failed, then ask how long those attempts took. A latency number without traffic volume can make one slow request look like a fleet-wide regression.

```mermaid
flowchart LR
    A["Per-series counters"] --> B["Rate per series"]
    B --> C["Group by job"]
    B --> D["Group by job and bucket"]
    C --> E["Throughput and fractions"]
    D --> F["Latency quantile"]
```

1. **Per-series counters** keep each instance, outcome, and bucket separate. Their values may reset independently.
2. **Rate per series** turns each counter's samples into an estimated increase per second before any labels are discarded.
3. **Group by job** adds the rates that belong to the same service. For a fraction, do that separately for the numerator and denominator.
4. **Group by job and bucket** adds matching bucket rates across replicas and outcomes while retaining the bucket boundary.
5. **Throughput and fractions** use the grouped rates to show attempts per second and the share meeting a condition.
6. **Latency quantile** estimates a duration from the grouped bucket rates. A quantile is a boundary below which a chosen fraction of the observations fall.

### Calculate rates before aggregating

`rate` estimates average increase per second. It requires at least two usable samples. For counters it accounts for observed resets, and it extrapolates toward the window boundaries according to sample spacing. The result is an estimate from the samples that exist, not a recount of every request. A window spanning several scrape intervals is less likely to yield no result after one missed scrape, but it also smooths short bursts.

The following expression is valid but wrong for fleet throughput. The `[5m:15s]` is a *subquery*: it evaluates the inner expression every 15 seconds over five minutes, here creating a history of the fleet total. That total can't reliably tell `rate` which process restarted.

```promql
# Wrong: the fleet total can hide an individual counter reset.
rate((sum by (job) (checkout_duration_seconds_count{job="checkout"}))[5m:15s])
```

Suppose replica A moves from `120` to `5` after a restart, and replica B moves from `800` to `820`. Their sum drops from `920` to `825`. Applying `rate` to that sum can make it treat the drop as a reset of the combined counter. If B grows by enough to offset A's drop, the sum may hide A's reset entirely. Apply `rate` while each counter still has its own identity:

```promql
# Right: detect resets per instance and outcome before summing.
sum by (job) (
  rate(checkout_duration_seconds_count{job="checkout"}[5m])
)
```

### Divide totals, not replica percentages

A fleet error fraction should give each attempt equal weight. If one replica fails its only attempt and another fails one of 99 attempts, the fleet error fraction is `2 / 100`, not the average of `100%` and roughly `1%`. Averaging replica percentages gives both replicas equal weight despite the difference in traffic.

```promql
# Right: compute the error and attempt rates for the same job and window.
sum by (job) (
  rate(checkout_duration_seconds_count{job="checkout", outcome="error"}[5m])
)
/
sum by (job) (
  rate(checkout_duration_seconds_count{job="checkout"}[5m])
)
```

Both sides have the same grouping, so PromQL pairs the numerator and denominator with the same `job` label. The result is a fraction: `0.02` means `2%`. If both rates are zero, the result is `NaN`, not a 0% error rate. If there are no usable series on one side, the result can be absent. Keep those cases separate from the case where attempts arrived but none failed.

### Keep histogram buckets until the last step

The 95th percentile, or *p95*, is the duration at or below which roughly 95% of the observed attempts finished. You cannot average the p95 values of two replicas to get the fleet's p95. Each value has already discarded the distribution needed to recompute the combined percentile.

Instead, combine the underlying bucket rates and ask `histogram_quantile` for p95. Keep `le`: removing it would merge the distinct upper bounds that the function needs.

```promql
# Right: aggregate matching buckets, then estimate p95.
histogram_quantile(
  0.95,
  sum by (job, le) (
    rate(checkout_duration_seconds_bucket{job="checkout"}[5m])
  )
)
```

The result is in seconds. For a classic histogram, Prometheus estimates where the quantile lies within a finite bucket by interpolating between the bucket boundaries. If the result falls between `0.25` and `0.5`, the stored counts cannot tell you exactly where within that interval the requests clustered. Keep bucket boundaries consistent across replicas; combining buckets from different layouts during a rollout does not produce one consistent fleet distribution.

If the question is “what share finished within 250 ms?”, use the actual bucket boundary instead of estimating p95:

```promql
sum by (job) (
  rate(checkout_duration_seconds_bucket{job="checkout", le="0.25"}[5m])
)
/
sum by (job) (
  rate(checkout_duration_seconds_count{job="checkout"}[5m])
)
```

Bucket membership at 250 ms is measured directly; the five-minute fraction still uses estimated rates. This expression includes failed attempts. If you want latency only for successful attempts, add `outcome="success"` to both selectors. Filtering just one side changes the population and answers a different question.

**Key points**
- Apply `rate` to each counter before summing across instances or outcomes.
- Divide aggregate rates for a request-weighted fraction; don't average replica percentages.
- Preserve `le` until after combining classic histogram buckets, and use a bucket directly for a fixed threshold.

## What Prometheus and PromQL Are NOT

```mermaid
flowchart LR
    A["Production question"] --> B["What happened to one order"]
    A --> C["Can users check out"]
    A --> D["Why is the query slow"]
    B --> E["Find the request record"]
    C --> F["Compare scrapes and outcomes"]
    D --> G["Check series and query scope"]
```

1. If the **Production question** is **What happened to one order**, **Find the request record** in logs or a request trace rather than creating one metric series for that order.
2. If the **Production question** is **Can users check out**, **Compare scrapes and outcomes**. A reachable metrics endpoint and a successful checkout are different observations.
3. If the **Production question** is **Why is the query slow**, **Check series and query scope**. Count the series the instrumentation creates and look at how much history the expression scans.

### Not a record of individual requests

A label such as `order_id` creates a new series for each distinct value. A filter by that label might make an individual query look convenient, but the application still has to hold meters, the scrape has to ship measurements, and Prometheus has to index and store the samples. Store an order identifier in a suitably protected request record, not in a metric label.

*Cardinality* is the number of distinct series. With 20 checkout replicas, two outcomes, five finite buckets, the `+Inf` bucket, `_count`, and `_sum`, the lab's three metric suffixes would account for `20 × 2 × 8 = 320` series. That excludes any other metrics. Each extra label can multiply that count. Short-lived label values also cause *churn*: series keep appearing and disappearing, while their historical samples remain until retention removes them. You can inspect the currently visible series for this family with:

```promql
count by (__name__) (
  {job="checkout", __name__=~"checkout_duration_seconds_(bucket|count|sum)"}
)
```

### Not proof that checkout is healthy

`up{job="checkout"} == 0` returns targets whose latest eligible scrape result is zero. It does not find a replica that has disappeared from the target list. Conversely, `absent(up{job="checkout"})` returns a sample with value `1` when no series matches, but it cannot tell you that one replica of a larger fleet is missing. To make that distinction, compare what Prometheus sees with the targets you expect.

```promql
up{job="checkout"} == 0
```

```promql
absent(up{job="checkout"})
```

A successful scrape says Prometheus can collect metrics. It does not say checkout can contact its dependencies or that requests reach the controller. A failed scrape says collection failed; it does not identify the user's symptom. Do not replace missing error fractions with zero just to keep a line on a chart. When a replica stops reporting, a fleet query may continue to produce a plausible result from the other replicas alone.

### Not free storage or free computation

A broad query over many matching series has to locate and read their samples. A shorter scrape interval stores more samples. A finer chart step asks for more evaluation points. Under load, several clients refreshing wide charts can compete with each other and with collection for CPU and memory. Start by narrowing selectors, time spans, and resolution to what the question needs.

If many clients repeatedly ask for the same aggregate, consider a *recording rule*: a scheduled PromQL query whose output Prometheus stores as a new series. Save this as `rules.yml`:

```yaml
groups:
  - name: checkout-queries
    interval: 30s
    rules:
      - record: job:checkout_duration_seconds_count:rate5m
        expr: |
          sum by (job) (
            rate(checkout_duration_seconds_count{job="checkout"}[5m])
          )
```

Run `promtool check rules rules.yml`, add `rule_files: [rules.yml]` at the top level of `prometheus.yml`, and restart the lab Prometheus process with the same command. Query `job:checkout_duration_seconds_count:rate5m` after the rule has evaluated with usable input. The rule still computes the original expression at its scheduled times. It makes repeated reads cheaper by writing a new, lower-cardinality result; it does not reduce the number of source series. For an occasional investigation, run the direct query instead.

**Key points**
- Keep metric labels bounded; an identifier per request turns monitoring into an expensive event store.
- Distinguish a failed scrape, an absent target, zero demand, and zero errors.
- Record frequently reused aggregates only when cheaper reads justify the scheduled work and extra storage.

## Putting It All Together

Return to the checkout incident. Use the same five-minute window to check traffic, failures, and duration. Before trusting any fleet result, verify that the replicas you expect are actually contributing measurements.

```mermaid
flowchart TD
    A["Check expected targets and checkout metric coverage"] --> B{"Required series have usable samples?"}
    B -->|"No"| C["Investigate missing measurements"]
    B -->|"Yes"| D["Check attempt rate"]
    D --> E{"Enough attempts?"}
    E -->|"No"| F["Keep the result inconclusive"]
    E -->|"Yes"| G["Compare errors and latency"]
    G --> H["Split by replica and outcome"]
```

1. **Check expected targets and checkout metric coverage**: compare `up{job="checkout"}` with the expected inventory, then check that the required checkout counters or buckets from each target have enough samples in the five-minute window. Use that evidence to answer **Required series have usable samples?** for the population you intend to describe.
2. If the answer is **No**, **Investigate missing measurements**. Say which replicas you cannot see instead of treating the remaining series as the whole fleet.
3. If the answer is **Yes**, **Check attempt rate**. Collection can succeed even when no checkout attempts complete.
4. From the attempt rate and the window, decide **Enough attempts?** for the claim you want to make. One failure out of one attempt is real, but it does not establish a sustained 100% failure rate.
5. If the answer is **No**, **Keep the result inconclusive**. Wait for more traffic or widen the window and state that you are now answering a longer-term question.
6. If the answer is **Yes**, **Compare errors and latency**. Look at the error fraction and either the 250 ms fraction or p95, depending on the question.
7. **Split by replica and outcome** to see which part of the fleet contributes the failures or slow attempts. The fleet aggregate tells you the size of the symptom; the split tells you where to investigate.

For that last step, keep `instance` and `outcome` in the grouping:

```promql
sum by (job, instance, outcome) (
  rate(checkout_duration_seconds_count{job="checkout"}[5m])
)
```

Compare each instance's error rate with its traffic. A busy replica can account for the most errors without having the highest error fraction. If you need the fraction per replica, add `instance` to the grouping on **both** sides of the earlier division. If you need p95 per replica, add `instance` to the histogram grouping and keep `le`. The measurements do not change; the question changes because you choose which distinctions to preserve.

The incident handoff can now be specific: “Both expected replicas are reporting. One accounts for most of the errors, and the other is handling most of the traffic. The fraction of recorded attempts finishing within 250 ms fell.” That is enough to direct an investigation. It does not pretend that measurements alone reveal why the replica failed.

**Key points**
- Verify collection and traffic before interpreting error fractions or percentiles.
- Start with a fleet result, then retain the labels that locate the problem.
- State the window, measured population, and missing evidence when you report a result.
