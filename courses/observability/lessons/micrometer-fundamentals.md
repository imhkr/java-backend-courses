# Micrometer Fundamentals

At 10:02, customers start retrying checkout because shipping quotes feel slow. The shipping service logs an error when a carrier refuses a quote, but nothing when the carrier takes two seconds and eventually succeeds. You can find individual failures. You cannot tell whether they are common enough to explain the slowdown.

You add a count of quote attempts and measure how long each attempt takes. Instead of reading hundreds of log lines, you can now ask two questions: Of the attempts that finished in the last five minutes, what fraction failed? Of the successful attempts, how many finished within 250 milliseconds?

The first version records the customer’s postal code with each measurement so you can filter results by destination. It works locally. In production, each distinct postal code creates another set of measurements, consuming memory in the service and creating more work for the monitoring system. You replace postal code with two fixed labels: the carrier and the result.

The next time checkout slows down, you can see that successful quotes from the primary carrier are taking longer, while its failure rate is steady. That narrows the investigation without requiring the application to retain a record of every quote.

**Micrometer is a Java library that aggregates application measurements into named, optionally tagged meters. A registry adapts those measurements for a monitoring system. The application is responsible for keeping tag cardinality bounded.**

## Start With the Question You Need to Answer

A *meter* is a named instrument that collects measurements. A *registry* owns the meters your application records into and adapts them to a particular monitoring system. A *tag* is a key-value label, such as `carrier=primary`. The meter name and tag set identify a meter in a registry. Recording a second measurement with the same name and tags updates the same meter; it does not create an event record.

For shipping quotes, define an *attempt* as one invocation of the carrier client that returns or throws. The application records its elapsed time and one of two outcomes: `success` or `failure`. That boundary matters. If the client retries internally, one recorded attempt includes the time spent on all those retries. It does not tell you how many network requests the client sent.

```mermaid
flowchart LR
    A["Quote attempt"] --> B["Result and elapsed time"]
    B --> C["Carrier and outcome tags"]
    C --> D["Timer in the registry"]
    D --> E["Completed count and total time"]
    D --> F["Count within 250 ms"]
```

1. **Quote attempt** begins when the service is about to call the carrier client, not when the incoming HTTP request enters the application.
2. **Result and elapsed time** become known when the call exits. The service captures both at that boundary so failed attempts are measured as well as successful ones.
3. **Carrier and outcome tags** place the measurement into one of a small number of known groups. They let you compare `primary` with `backup`, and `success` with `failure`.
4. **Timer in the registry** aggregates the measurement into the meter for that combination. It does not keep the individual quote or its duration for later retrieval.
5. **Completed count and total time** come from the timer. The count lets you compare failures with all completed attempts, and the total lets you compute a mean over an interval using changes in both values.
6. **Count within 250 ms** comes from a configured duration bucket. A *bucket* counts measurements at or below a boundary, so this bucket answers the threshold question without retaining individual durations.

Choose the instrument based on what a single observation means. A *counter* is incremented by positive amounts: use it for events without a duration, such as quotes served from a cache. A *timer* records non-negative durations and already counts them. Do not add a separate counter for completed carrier attempts unless it measures something that the timer does not. Two recording paths can drift when one is skipped on an exceptional exit.

A *gauge* samples a value that can rise or fall, such as how many carrier calls are currently active. It answers a different question from a timer. A call stuck in the carrier client is active but not yet in the timer’s completed count. A quiet timer can mean either that traffic stopped or that requests stopped finishing.

The application names the timer `shipping.quote.duration`, using dots to separate words. This is the Micrometer name; the monitoring system may expose a different spelling and attach units. Choose a name that describes what was measured, and leave the unit conversion to the registry.

**Key points**
- Define exactly where an operation starts and what counts as completion.
- A timer already counts the durations it records.
- Use a gauge for current state and a counter for events without durations.

## Instrument a Carrier Call

In a Spring Boot web application, add Actuator, which provides management endpoints, and the Prometheus registry, which exposes meters in a format Prometheus can read. A *scrape* is one read of that metrics endpoint. This Maven fragment assumes a project that already uses Spring Boot’s dependency management and has a running web application.

```xml
<dependencies>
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

In `application.yml`, expose the Prometheus endpoint for local inspection. Configure a 250 ms service-level objective boundary on this timer. Here, the boundary is a measurement setting: it adds a bucket. It does not enforce a timeout or declare how many attempts must meet the target.

```yaml
management:
  endpoints:
    web:
      exposure:
        include: "health,prometheus"
  metrics:
    distribution:
      slo:
        "shipping.quote.duration": "250ms"
```

The service below owns one timer per carrier and outcome. `EnumMap` is a JDK map designed for enum keys. Its contents are built in the constructor and never changed afterward. Registering all four timers at startup makes the expected combinations visible before traffic arrives and keeps meter lookup off the request path.

```java
package com.example.shipping;

import java.math.BigDecimal;
import java.util.EnumMap;
import java.util.Locale;
import java.util.Map;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import org.springframework.stereotype.Service;

@Service
public final class ShippingQuoteService {

    public enum Carrier {
        PRIMARY, BACKUP
    }

    public interface CarrierClient {
        BigDecimal quote(Carrier carrier, String postalCode);
    }

    private enum Outcome {
        SUCCESS, FAILURE
    }

    private final CarrierClient client;
    private final MeterRegistry registry;
    private final Map<Carrier, EnumMap<Outcome, Timer>> timers;

    public ShippingQuoteService(CarrierClient client, MeterRegistry registry) {
        this.client = client;
        this.registry = registry;
        this.timers = new EnumMap<>(Carrier.class);

        for (Carrier carrier : Carrier.values()) {
            var byOutcome = new EnumMap<Outcome, Timer>(Outcome.class);
            for (Outcome outcome : Outcome.values()) {
                Timer timer = Timer.builder("shipping.quote.duration")
                        .description("Time to complete a carrier quote attempt")
                        .tag("carrier", carrier.name().toLowerCase(Locale.ROOT))
                        .tag("outcome", outcome.name().toLowerCase(Locale.ROOT))
                        .register(registry);
                byOutcome.put(outcome, timer);
            }
            timers.put(carrier, byOutcome);
        }
    }

    public BigDecimal quote(Carrier carrier, String postalCode) {
        var byOutcome = timers.get(carrier);
        var sample = Timer.start(registry);
        var outcome = Outcome.FAILURE;
        try {
            BigDecimal price = client.quote(carrier, postalCode);
            outcome = Outcome.SUCCESS;
            return price;
        } finally {
            sample.stop(byOutcome.get(outcome)); // Record failures as well as successes.
        }
    }
}
```

Provide a Spring bean implementing `CarrierClient` when you wire the service into your application. The interface is the measurement boundary: returning a price means success, and throwing means failure. If the real client returns an object representing a refusal rather than throwing, classify that object explicitly before setting `outcome`. Micrometer cannot infer business success from a normal Java return.

Starting a `Timer.Sample` records the start time without choosing the destination timer. Stopping it after the result is known lets you pick `success` or `failure` without duplicating the carrier call or creating a timer on every request. The `finally` block does not catch the client’s exception; it records the measurement as the call exits.

```mermaid
flowchart TD
    A["Choose carrier timers"] --> B["Start sample"]
    B --> C["Call carrier client"]
    C -->|Returns price| D["Choose success"]
    C -->|Throws| E["Keep failure"]
    D --> F["Stop sample in finally"]
    E --> F
    F -->|Completes normally| G["Return price or propagate client error"]
    F -->|Throws| H["Propagate recording error instead"]
```

1. **Choose carrier timers** selects the already registered set for `primary` or `backup` before timing begins.
2. **Start sample** captures the start time before the client executes.
3. **Call carrier client** runs the synchronous operation. If it returns a price, execution goes to **Choose success**. If it throws, execution goes to **Keep failure** with the initial outcome unchanged.
4. Both outcomes go to **Stop sample in finally**. The service attempts to record one duration in the selected timer.
5. If `finally` completes normally, the caller gets the original price or client exception. If recording throws, that failure propagates instead.

The synchronous boundary is deliberate. If you change `CarrierClient` to return a future, the same `finally` would measure how long it took to *return the future*, not how long it took to obtain a quote. Move the stop operation to the point that observes completion, including exceptional completion, and define how cancellation should be counted.

**Key points**
- Register a small, known set of meters once and reuse them.
- Start the sample before the work, then choose its outcome timer when the work completes.
- Time the result you care about, not the act of scheduling it.

## Under the Hood

There are three separate paths: registration at startup, recording on the application thread, and export on the management request thread. Keeping these paths separate explains why a timed call does not have to wait for Prometheus. The completed-duration timer does not include a call until the sample is stopped and recorded; a separate in-flight gauge can reflect the call while it is running.

The diagram shows the case where the service receives `PrometheusMeterRegistry` directly.

```mermaid
sequenceDiagram
    participant S as Quote service
    participant R as PrometheusMeterRegistry
    participant A as Timer.Sample
    participant C as Clock
    participant T as Timer
    participant P as PrometheusScrapeEndpoint
    participant N as PrometheusRegistry
    S->>R: Register timer via Timer.Builder
    R->>N: Register Micrometer-backed collector if needed
    R-->>S: Return timer handle
    par Record an attempt
        S->>A: Start sample via Timer.start(registry)
        A->>C: Read monotonic start time
        A-->>S: Return sample
        Note over S: Carrier client returns or throws
        S->>A: Stop sample with selected timer
        A->>C: Read monotonic finish time
        A->>T: Record elapsed nanoseconds
    and Serve a scrape
        P->>N: Scrape registered collectors
        N-->>P: Return metric snapshots
        Note over P: Encode snapshots for the management response
    end
```

1. In its constructor, the **Quote service** uses `Timer.Builder` to register a timer for each carrier and outcome. `PrometheusMeterRegistry` makes the meters available to the Prometheus client through its collectors.
2. The Micrometer registry returns a **Timer** handle, which the service caches.
3. On the application thread, `Timer.start(registry)` creates a **Timer.Sample** that reads the registry’s monotonic **Clock**. The carrier client then runs without involving the scrape endpoint.
4. After the client returns or throws, the service passes the selected timer to `sample.stop(timer)`. The sample reads the clock again and subtracts the start reading.
5. The **Timer.Sample** records the elapsed nanoseconds in the selected **Timer**, which updates its aggregates.
6. Independently, **PrometheusScrapeEndpoint** asks the Prometheus client’s **PrometheusRegistry** to scrape the registered collectors. Collection can happen before, during, or after a recording operation.
7. The client registry returns metric snapshots. The endpoint encodes them for the management response; it does not retrieve individual quotes.

### Startup: Register the Instruments

When Spring creates `ShippingQuoteService`, it supplies a `MeterRegistry` through the constructor. Actuator configures the available registries and applies metric configuration. The concrete registry receiving the recording might be reached through a `CompositeMeterRegistry`, which forwards measurements to its member registries. For the Prometheus export path in this example, the registry that exposes the metrics is `PrometheusMeterRegistry`.

`Timer.builder("shipping.quote.duration")` creates a `Timer.Builder`. The calls to `description` and `tag` add metadata. `register(registry)` asks the registry for a timer using a `Meter.Id`; the ID carries information about the meter, including its name, tags and type. For a matching timer already registered, the registry returns the existing meter rather than giving each caller independent counts.

A registry’s `MeterFilter` can map or deny meter registrations and configure distributions. Boot’s configuration for `shipping.quote.duration` supplies the 250 ms boundary at this stage. This is why the place to change the timer’s bucket layout is its registration configuration, not an argument passed to `sample.stop(...)` on each request. Registering the same name and tags again is not a way to create a second timer with different buckets.

The service registers four IDs for `shipping.quote.duration` in each process: two carriers multiplied by two outcomes. Each backing Prometheus timer holds in-memory aggregate state. If the service holds a composite timer, that handle forwards recordings to its child timers rather than accumulating its own copy. Adding a duration bucket increases the histogram state and the number of values available for export; it does not allocate one slot for each completed quote.

### Request Time: Read the Clock and Update the Timer

`Timer.start(registry)` creates a `Timer.Sample` using the registry’s `Clock`. It captures `Clock.monotonicTime()`. A *monotonic clock* is for elapsed time: an adjustment to the calendar clock does not make a request appear to have taken minus three seconds. The sample holds the start reading, not a reference to the postal code or a copy of the result.

`Timer.Sample.stop(timer)` reads monotonic time again and records the difference on the specified `Timer` in nanoseconds. The timer translates the recorded duration as needed for its registry. In the Prometheus representation, durations are exposed in seconds, so the configured `250ms` threshold appears as the numeric boundary `0.25`.

The timer’s count and accumulated duration are separate numeric aggregates. The configured bucket adds another aggregate for measurements at or under the boundary. A successful primary quote that takes 200 ms adds one to that timer’s count, contributes its duration to the total, and adds one to its 250 ms bucket. A primary quote that fails after 400 ms updates the failure timer’s count and total, but not its 250 ms bucket.

Concurrent application threads can record into the same timer. They do not append to a queue of quotes waiting for export. The registry implementation maintains concurrency-safe aggregates, and a scrape is not a transaction that freezes every meter at the same instant. Do not treat the exported values as an exact reconciliation of all requests in flight.

### Export Time: Read the Aggregates

When a management request reaches `/actuator/prometheus`, Actuator’s `PrometheusScrapeEndpoint` gets metric snapshots from `io.prometheus.metrics.model.registry.PrometheusRegistry` and encodes them in the selected response format. The Micrometer-backed collectors read aggregate state; they do not call the carrier or flush a buffer of individual requests.

A *time series* is a sequence of samples with the same exported metric name and label set. One Micrometer timer can produce several time series, such as its count, its total duration and individual buckets. A Prometheus server periodically stores samples from those series; a direct `curl` request only shows the current export.

For this timer, look for `shipping_quote_duration_seconds_count`, `shipping_quote_duration_seconds_sum`, and `shipping_quote_duration_seconds_bucket`. Bucket series have an `le` label, which means “less than or equal to.” The `le="0.25"` count includes durations at exactly 250 ms as well as shorter durations. The count and total duration are cumulative for the life of the meter in the process. A restart creates new aggregates; a lower count afterward does not mean requests were undone.

### See It Yourself

With the application running locally on port 8080 and the endpoints exposed, use the following commands. A `curl` helper is not needed in the Java service. The first command lists only this timer’s relevant exported values; the second lets you watch them while you submit quotes through the application.

```bash
curl -fsS http://localhost:8080/actuator/prometheus \
  | grep -E '^shipping_quote_duration_seconds_(count|sum|bucket)\{'
```

```bash
while true; do
  curl -fsS http://localhost:8080/actuator/prometheus \
    | grep -E '^shipping_quote_duration_seconds_(count|sum|bucket)\{'
  sleep 2
done
```

Try a client that returns normally, then one that throws. Check that the corresponding `outcome` count moves each time. To see the timing boundary without an exporter, put a breakpoint on `sample.stop(...)` and inspect `outcome` after the client returns or throws. Do not use the duration from a paused debugger as evidence about production latency.

**Key points**
- Registration creates or finds a meter; recording updates an existing meter.
- `Timer.Sample` measures elapsed time with the registry’s monotonic clock.
- Scrapes read aggregates independently of the application calls that update them.

## Control Cost and Failure Modes

The easiest way to make metrics expensive is to use real-world identifiers as tags. *Cardinality* is the number of distinct values or combinations a label scheme creates. With two carriers and two outcomes you have at most four timer IDs in a process. If both carriers see both outcomes for each of 10,000 distinct postal codes, adding postal code as a tag increases the upper bound to 40,000 timer IDs. Each can export multiple series, and each application replica contributes its own samples.

```mermaid
flowchart TD
    A["Proposed tag dimension"] --> B{"Small, known set of values?"}
    B -->|Yes| C["Register approved values"]
    B -->|No| D["Omit this tag dimension"]
    C --> E["Bounded meter count"]
    D --> F["Use approved diagnostic context"]
```

1. **Proposed tag dimension** is a key someone wants to filter on, such as `postal_code`. Each distinct postal code would be a value for that key.
2. **Small, known set of values?** asks whether the application can enumerate the allowed values and whether that set is small enough given the other tags. An enum is a way to enforce the set, not proof that the set is cheap.
3. On **Yes**, **Register approved values** keeps only the values the team chose to expose. `primary` and `backup` are useful because they point to different client routes you can investigate.
4. **Bounded meter count** follows from having a finite set for every dimension. Budget for the product of those sets, then account for buckets and replicas.
5. On **No**, **Omit this tag dimension** prevents identifiers in that dimension from allocating more meters as traffic arrives.
6. **Use approved diagnostic context** means using a log or trace for single-request detail when needed and permitted. It does not mean moving sensitive data from metrics into logs without review.

This is the wrong pattern. It compiles, but does a registry lookup per recording and lets input define the meter identity. Only use this snippet to recognize the mistake; do not install it alongside the earlier service.

```java
package com.example.shipping;

import java.time.Duration;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;

public final class PostalCodeQuoteMetrics {

    private final MeterRegistry registry;

    public PostalCodeQuoteMetrics(MeterRegistry registry) {
        this.registry = registry;
    }

    public void record(String postalCode, Duration elapsed) {
        Timer.builder("shipping.quote.duration")
                .tag("postal_code", postalCode) // Input creates new meter IDs.
                .register(registry)
                .record(elapsed);
    }
}
```

The right pattern is the cached timer map in `ShippingQuoteService`: an input can select a preexisting carrier or outcome, but it cannot invent one. As a second line of defense, this optional configuration puts a limit on distinct values of the `carrier` tag for matching meter names. The limit leaves room beyond the two production carriers. A denied meter does not collect measurements, so the cap is not a substitute for choosing valid tags.

```java
package com.example.shipping;

import io.micrometer.core.instrument.config.MeterFilter;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class QuoteMetricsLimits {

    @Bean
    MeterFilter quoteCarrierTagLimit() {
        return MeterFilter.maximumAllowableTags(
                "shipping.quote.duration",
                "carrier",
                4,
                MeterFilter.deny()); // Bound unexpected carrier values.
    }
}
```

That filter does not protect against a new `postal_code` tag. Review the entire label set, including tags added by shared configuration. Also keep tag keys consistent for a metric name. Two teams should not register `shipping.quote.duration` with `carrier` and `outcome` in one path and with `carrier` and `region` in another.

Bucket choice has a similar cost. Start with the boundary that drives a decision. One 250 ms boundary answers “how many met this threshold?” but not “was the 95th percentile 100 ms or 200 ms?” Additional buckets provide more information about the distribution at the expense of more exported series. Do not turn on a broad set of buckets for every timer just because one operation needs it.

Finally, expose the endpoint deliberately. A scrape can reveal operation names, dependencies, traffic levels and failure patterns. The local `application.yml` shows what to expose, not who should be allowed to see it. Restrict production access to authorized collectors. If scrapes grow slow as the application grows, inspect series count and response size before increasing scrape frequency.

**Key points**
- Budget tag combinations, exported values per meter, and replicas together.
- Bound tag values in code; a registry filter is a fallback that can drop data.
- Configure buckets for decisions you actually need to make.

## What Micrometer Is NOT

```mermaid
flowchart LR
    A["Observability question"] --> B["What happened to one quote"]
    A --> C["What changed over an hour"]
    A --> D["How many calls are active now"]
    B --> E["Use a log or trace"]
    C --> F["Read stored metric samples"]
    D --> G["Sample an in-flight gauge"]
```

1. **Observability question** is the question you need answered before you pick an instrument or a place to look.
2. **What happened to one quote** requires details about an individual operation. **Use a log or trace** means following the record of that operation instead of trying to reconstruct it from aggregates.
3. **What changed over an hour** requires measurements taken at different times. **Read stored metric samples** means using the monitoring system’s retained observations, not an hour of history from the application’s endpoint.
4. **How many calls are active now** requires a current value. **Sample an in-flight gauge** reads the number of calls that have started but not yet finished. It does not identify individual calls.

### Not an Event Store

A timer cannot tell you which customer waited two seconds or what response the carrier returned. Aggregation loses that information by design. Use a structured log or a trace for individual events, with identifiers handled according to your data policy. Do not attach unique request IDs to a metric to try to make it work like a log.

### Not the Monitoring Server

A registry records measurements and, in this example, lets a server scrape them. It does not provide durable retention, dashboards, or alerts. If no server collects the endpoint and the process restarts, the old process’s meter values are gone. A working scrape endpoint proves export is available; it does not prove a collector reached it or saved the data.

### Not a Live View of Every Request

A timer records when an attempt finishes. During a carrier stall, its completed count can flatten while the number of active calls rises. If current concurrency is operationally useful, instrument it separately. This example uses `AtomicInteger`, a JDK integer that supports atomic updates, and registers a gauge that samples it.

```java
package com.example.shipping;

import java.math.BigDecimal;
import java.util.concurrent.atomic.AtomicInteger;

import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;

public final class InFlightQuoteClient implements ShippingQuoteService.CarrierClient {

    private final ShippingQuoteService.CarrierClient delegate;
    private final AtomicInteger active = new AtomicInteger();

    public InFlightQuoteClient(
            ShippingQuoteService.CarrierClient delegate, MeterRegistry registry) {
        this.delegate = delegate;
        Gauge.builder("shipping.quote.inflight", active, AtomicInteger::get)
                .description("Carrier quote attempts currently executing")
                .register(registry);
    }

    @Override
    public BigDecimal quote(ShippingQuoteService.Carrier carrier, String postalCode) {
        active.incrementAndGet();
        try {
            return delegate.quote(carrier, postalCode);
        } finally {
            active.decrementAndGet(); // Failed quotes leave the active count too.
        }
    }
}
```

If you wire this wrapper, create one instance for the carrier client and inject it into the service. The wrapper keeps a strong reference to `active`; a gauge ordinarily holds only a weak reference to the object it samples, so registering a temporary object and discarding it is not enough. A scrape can still miss a short spike that starts and ends between samples. This gauge is useful for spotting work that stays active, not for finding exact peak concurrency.

**Key points**
- Metrics summarize groups of operations; logs and traces describe individual operations.
- The collector, not the application registry, holds your historical samples.
- A completed-duration timer and an in-flight gauge answer different questions.

## Putting It All Together

Suppose your collector observes that, over a five-minute interval on one running instance, 1,000 primary-carrier attempts finish. Of those, 980 succeed and 20 fail. Of the successful attempts, 880 meet the 250 ms threshold. These numbers describe three different things: completed volume, a 2% attempt failure fraction, and about 89.8% of successful attempts meeting the duration target.

The denominator is a design decision. If you want “how often did the carrier return a successful quote within 250 ms?”, divide the same fast-success count by all 1,000 attempts. That yields 88%. Do not compare these two ratios as though they describe the same target. Also do not divide raw lifetime buckets by a recent count. The numerator and denominator must describe the same time interval and population.

```mermaid
flowchart TD
    A["Inspect the same interval"] --> B{"Completions slow down"}
    B -->|Yes| C["Check in-flight calls"]
    B -->|No| D["Compare outcomes and timing"]
    C --> H{"In-flight gauge stays elevated?"}
    H -->|Yes| E["Investigate active work"]
    H -->|No| G["Check request arrivals"]
    D --> F["Identify the affected carrier"]
```

1. **Inspect the same interval** means comparing changes in count and bucket values over a common window rather than comparing totals taken over different periods.
2. **Completions slow down** asks whether fewer attempts are finishing per unit of time. The **Yes** path goes to **Check in-flight calls** because fewer completions alone cannot distinguish low traffic from stalled work.
3. **Investigate active work** means looking at carrier timeouts and waiting calls if the in-flight gauge stays elevated. If it does not, check whether fewer requests are arriving before blaming the carrier.
4. The **No** path goes to **Compare outcomes and timing**. Stable completed volume can still hide rising failures or worse latency among successful calls.
5. **Identify the affected carrier** uses the `carrier` tag to narrow the investigation. The metric can show which group changed; it cannot establish the cause of the change on its own.

Start with one timer, a few meaningful tags, and a duration boundary you can explain. Verify that success and failure both reach the timer, then inspect what your chosen registry actually exports. Add an in-flight gauge only if seeing unfinished work would change how you respond. You are building a small set of measurements that let you choose the next useful investigation, not a copy of every request.

**Key points**
- Use the same time interval and population for the numerator and denominator of a ratio.
- Distinguish fewer completions from slower successful completions.
- Keep a metric when it helps someone make a decision during an incident.
