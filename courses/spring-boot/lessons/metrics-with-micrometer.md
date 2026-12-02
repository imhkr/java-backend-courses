# Metrics with Micrometer

The checkout team had a green dashboard and a growing support queue. The dashboard showed that the average HTTP request finished in 80 milliseconds. Customers, meanwhile, were waiting seconds to place an order. Fast requests to browse products kept the average low, and the checkout handler returned HTTP 200 even when the payment provider declined an authorization.

The team added a payment timer and labeled each measurement with the order ID. That helped them find one slow order. It also gave their monitoring system a new series to store for every order. Over the next traffic spike, collecting and querying the measurements became more expensive, and the team still had no reliable answer to a simple question: what fraction of payment attempts finished within 300 milliseconds?

They replaced order IDs with three outcomes: `approved`, `declined`, and `error`. They also published a count of how many attempts finished within 300 milliseconds. Now they could combine measurements across application instances, separate legitimate declines from errors, and tell whether customers were experiencing a broad slowdown or a problem on one instance.

The change was not just a better dashboard. The team decided what counted as an attempt, which distinctions were worth storing, and how the numbers should combine when more instances came online. Those decisions are the work of instrumentation.

**Micrometer is a Java instrumentation library that records measurements in named meters with optional key-value tags. Registries hold the meters and can expose or publish measurements to monitoring systems. Keeping tag values bounded is an instrumentation choice.**

## Start With the Question

A *meter* is a named instrument in your application. A *tag* is a key-value label attached to that instrument, such as `outcome=declined`. A *registry* creates and holds meters and adapts them to a particular monitoring system. In this lesson, Prometheus periodically fetches measurements over HTTP. Each fetch is called a *scrape*.

A *time series* is a sequence of timestamped samples for one exported metric name and one exact set of labels. One Micrometer timer can produce several series: one for completed operations, one for accumulated duration, and several more if you publish duration buckets. *Cardinality* is the number of distinct label combinations. It matters in the application as well as in Prometheus: each distinct meter identity requires local state before a scrape ever takes place.

```mermaid
flowchart LR
    Q["Checkout question"]
    B["One authorization attempt"]
    O["Three outcomes"]
    T["Payment timer"]
    P["Prometheus series"]
    Q --> B --> O --> T --> P
```

1. **Checkout question** asks how often payment authorizations finish within 300 milliseconds and how often they fail with an error.
2. **One authorization attempt** is one gateway invocation. The sample starts just before the call and stops in `finally`. The duration includes the small amount of wrapper work between those readings, but excludes earlier request handling and later checkout work.
3. **Three outcomes** distinguish `approved`, `declined`, and `error`. A decline is a completed business decision, not necessarily a fault in the application or provider.
4. **Payment timer** counts completed attempts and measures their elapsed time. There is one timer for each outcome.
5. **Prometheus series** stores the exported measurements separately by outcome and scrape target so you can compare or combine them later.

Use a *counter* when you need a running total of events with no duration, such as the number of retry attempts. Use a *timer* when you need both a completion count and elapsed time. Adding a counter beside a timer just to count the same completions gives you another series and another opportunity for the two instruments to disagree.

Use a *gauge* for a value that can rise or fall, such as the number of authorizations currently in flight. A gauge reports the value when it is sampled. If concurrency briefly reaches 200 and falls back to 10 before a scrape, a gauge sampled at 10 cannot tell you that the spike happened. A timer has the complementary blind spot: an attempt that never returns has not yet contributed a completed duration.

Decide what the timer means before naming it. If the payment gateway retries internally, the timer in this lesson measures the whole gateway call, including those retries and any waiting inside that call. If the caller invokes the gateway again separately, the timer records a separate attempt. Neither count necessarily equals the number of distinct orders. An alert about attempts should not be described as an alert about customers.

**Key points**
- Define the operation and its completion boundary before choosing a meter.
- A timer already counts completed operations.
- A tag is useful only if its possible values are bounded and worth querying.

## Instrument One Business Operation

In a Spring Boot application that already includes `spring-boot-starter-webmvc`, add these dependencies in the Maven `pom.xml`. The Boot parent or dependency management supplies their versions. Actuator provides the management endpoint, and the Prometheus registry translates Micrometer measurements into the format Prometheus scrapes.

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

Put the following in `application.yml`. The first setting exposes the Prometheus endpoint over HTTP. The second gives meters a shared `application` tag, which lets you select this service in a monitoring system that collects several applications. The final setting configures a *histogram*, a set of counters that record how many observations fell within specified limits. Here you ask for cumulative bucket counts at three thresholds: an attempt within 100 milliseconds also counts as within 300 and 1,000 milliseconds.

```yaml
management:
  endpoints:
    web:
      exposure:
        include: "health,prometheus"
  metrics:
    tags:
      application: checkout
    distribution:
      slo:
        "checkout.payment.authorization": "100ms,300ms,1s"
```

This lesson uses explicit thresholds rather than a full percentile histogram. The configuration name `slo` stands for *service-level objective*, a measurable target such as “99% of completed attempts finish within 300 milliseconds.” The YAML creates a bucket at that boundary. It does not set the 99% target or create an alert.

```mermaid
flowchart TD
    A["Start sample; set error timer as fallback"]
    G["Call payment gateway"]
    D["Gateway returns or throws"]
    Y["Select approved timer"]
    N["Select declined timer"]
    E["Keep error timer"]
    F["Stop sample against selected timer in finally"]
    A --> G --> D
    D -->|Returns true| Y
    D -->|Returns false| N
    D -->|Throws| E
    Y --> F
    N --> F
    E --> F
```

1. **Start sample; set error timer as fallback** captures a start reading and initializes the timer to use if the gateway throws.
2. **Call payment gateway** performs the work you want to time.
3. **Gateway returns or throws** determines whether the code selects a timer from the returned value or keeps the fallback.
4. **Select approved timer** follows a `true` return from the gateway.
5. **Select declined timer** follows a `false` return from the gateway.
6. **Keep error timer** follows a thrown exception, which skips the timer assignment after the call.
7. **Stop sample against selected timer in finally** attempts to record the duration once. If recording completes normally, the original return value or exception reaches the caller. If recording throws, its exception takes precedence.

The gateway interface gives application code an explicit boundary to instrument. Its contract is intentionally small: `false` means the provider made a decision; a failure to obtain a decision is an exception. Put each public type in its own file.

```java
package com.example.checkout;

public interface PaymentGateway {
    boolean authorize(String orderId, long amountInCents);
}
```

```java
package com.example.checkout;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import org.springframework.stereotype.Service;

@Service
public final class PaymentAuthorizationService {
    private final PaymentGateway gateway;
    private final MeterRegistry registry;
    private final Timer approvedTimer;
    private final Timer declinedTimer;
    private final Timer errorTimer;

    public PaymentAuthorizationService(PaymentGateway gateway, MeterRegistry registry) {
        this.gateway = gateway;
        this.registry = registry;
        this.approvedTimer = registerTimer(registry, "approved");
        this.declinedTimer = registerTimer(registry, "declined");
        this.errorTimer = registerTimer(registry, "error");
    }

    public boolean authorize(String orderId, long amountInCents) {
        Timer.Sample sample = Timer.start(registry);
        Timer outcomeTimer = errorTimer; // Keep this outcome if the gateway throws.
        try {
            boolean approved = gateway.authorize(orderId, amountInCents);
            outcomeTimer = approved ? approvedTimer : declinedTimer;
            return approved;
        } finally {
            sample.stop(outcomeTimer);
        }
    }

    private static Timer registerTimer(MeterRegistry registry, String outcome) {
        return Timer.builder("checkout.payment.authorization")
                .description("Elapsed time of a payment gateway authorization attempt")
                .tag("outcome", outcome)
                .register(registry);
    }
}
```

The constructor runs once for the normal singleton service bean. It registers all three meters, so no new outcome value or meter lookup is needed on the request path. The `finally` block records once on both normal and exceptional exits. The code does not swallow an exception to make a metric look better.

For a local demonstration, this `PaymentGateway` supplies repeatable outcomes without contacting a provider. The Spring *profile* named `metrics-demo` enables the bean only when you select that profile. In a real application, use your existing provider adapter instead, and do not enable the demo bean alongside it.

```java
package com.example.checkout;

import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;

@Component
@Profile("metrics-demo")
public final class DemoPaymentGateway implements PaymentGateway {
    @Override
    public boolean authorize(String orderId, long amountInCents) {
        if (amountInCents == 900) {
            throw new IllegalStateException("Simulated provider failure");
        }
        return amountInCents < 1_000;
    }
}
```

A small controller makes the example observable from a running application. It exposes a demo request path, not a real payment API. In particular, it does not implement authentication, validation, or protection against duplicate payment requests.

```java
package com.example.checkout;

import java.util.Map;

import org.springframework.context.annotation.Profile;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@Profile("metrics-demo")
public final class PaymentDemoController {
    private final PaymentAuthorizationService authorizations;

    public PaymentDemoController(PaymentAuthorizationService authorizations) {
        this.authorizations = authorizations;
    }

    @PostMapping("/demo/orders/{orderId}/authorization/{amountInCents}")
    public Map<String, Boolean> authorize(
            @PathVariable("orderId") String orderId,
            @PathVariable("amountInCents") long amountInCents) {
        return Map.of("approved", authorizations.authorize(orderId, amountInCents));
    }
}
```

In an empty example project, use this entry point to scan the package. If you already have a Boot application scanning `com.example.checkout`, use its existing entry point.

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

**Key points**
- Register a fixed set of timers at startup and reuse them on the request path.
- Choose the outcome at completion and record exactly once.
- Publish explicit duration buckets when you have explicit latency thresholds.

## Under the Hood

The same instrument takes part in three different activities: startup registration, request-time recording, and scrape-time collection. Keeping them separate explains both the cost of recording a measurement and why the dashboard can lag the application.

```mermaid
sequenceDiagram
    participant S as Service
    participant R as Micrometer PrometheusMeterRegistry
    participant X as Timer.Sample
    participant T as Timer
    participant E as Actuator PrometheusScrapeEndpoint
    participant N as Prometheus client registry
    participant C as Micrometer collector
    participant P as Prometheus server
    S->>R: Register three timers
    R->>N: Register collector for the timer family
    R-->>S: Return timer references
    S->>R: Obtain clock via Timer.start(registry) inside authorize
    Note over S: Call gateway, choose outcome timer on return or keep fallback on throw
    S->>X: Stop sample against selected timer in finally
    X->>T: Record elapsed nanoseconds
    P->>E: GET /actuator/prometheus
    E->>N: Scrape metric snapshots
    N->>C: Collect metrics
    C->>T: Read timer aggregates
    T-->>C: Return aggregate statistics
    C-->>N: Return metric snapshots
    N-->>E: Return collected snapshots
    Note over E: Serialize snapshots in the response format
    E-->>P: Send HTTP response
```

1. **Service** registers three timers with the **Micrometer registry** during bean construction. Their different `outcome` values give them distinct meter identities. The Micrometer registry registers a collector for the timer family with the **Prometheus client registry**.
2. **Service** retains the timer references, so recording does not require registration or lookup.
3. Inside `authorize`, before the gateway call, `Timer.start(registry)` uses the Micrometer registry’s clock to capture a monotonic start reading.
4. **Service** invokes the gateway on the caller’s thread. It selects the approved or declined timer on a normal return and keeps the error timer on an exception.
5. **Service** stops the **Sample** in `finally`. The sample computes elapsed time and records it in the selected **Timer**, without contacting Prometheus.
6. The **Prometheus server** later sends `GET /actuator/prometheus` on its own scrape schedule.
7. The **Endpoint** asks the **Prometheus client registry** for metric snapshots. The registry invokes its collectors, including the **Micrometer collector** that reads the timer aggregates.
8. The **Endpoint** serializes the returned snapshots using the selected Prometheus exposition format. The timer output contains aggregates, not individual order records.
9. The **Prometheus server** parses the HTTP response and stores samples for the exported series.

### Startup: a meter gets an identity

`Timer.builder(...)` creates a builder for the meter. Its `register(registry)` call goes through `MeterRegistry`, which uses a `Meter.Id` to describe the meter. The identity used for meter lookup is its name and tags. Giving two registrations the same name and tags but different descriptions does not create two independent timers. The practical consequence is that you should agree on a name and its meaning before multiple pieces of code start registering it.

Boot configures meter filters on the registry. A `MeterFilter` can transform tags, accept or deny a meter, or configure how its distribution is recorded. In this example, the application tag is applied to the meter identity and the configured duration boundaries are used for each matching timer. Filters need to be in place before meters are registered; changing a filter later does not rewrite previously recorded measurements into a new shape.

For the Prometheus export, `io.micrometer.prometheusmetrics.PrometheusMeterRegistry` supplies the backend-specific timer behavior. The registry retains meter entries in a map keyed by meter identity. That is why three fixed outcome values are different from three million possible order IDs: the latter are not temporary labels on a single object. They can become separate registry entries, each with its own measurement state.

### Request time: record into shared state

`Timer.start(registry)` creates a `Timer.Sample` using the registry’s `Clock`. The sample takes a monotonic reading, meaning the clock is used to measure elapsed time rather than to tell you the date. A wall-clock adjustment does not turn an ordinary request into a negative duration. When `sample.stop(outcomeTimer)` runs, it takes another monotonic reading and calls `Timer.record` with the difference in nanoseconds.

The MVC request thread records into the selected timer. Concurrent requests can share that same meter. The timer maintains aggregate state: completion count, accumulated duration, and bucket counts for the configured boundaries. It does not retain one duration object per order waiting for the next scrape. For a 250-millisecond approved attempt, the count increases by one and the total duration increases by 250 milliseconds. The attempt qualifies for the 300-millisecond and one-second exported buckets, but not the 100-millisecond bucket.

Recording is local work, not free work. Updating shared aggregates takes CPU, and tracking extra buckets increases the state the registry must maintain and export. The cost is usually easier to control by choosing a useful boundary and a small set of tags than by trying to instrument every method call in a hot path.

### Scrape time: turn state into series

Actuator’s `PrometheusScrapeEndpoint` scrapes the native `io.prometheus.metrics.model.registry.PrometheusRegistry`, which invokes the collectors registered by Micrometer. Micrometer maps the timer’s name when it registers the collector and provides timer measurements in seconds. The endpoint writes the returned snapshots using the selected Prometheus exposition format. For this timer, look for `checkout_payment_authorization_seconds_count`, `checkout_payment_authorization_seconds_sum`, and `checkout_payment_authorization_seconds_bucket`. Bucket samples have an additional label, `le`, meaning “less than or equal to.” The bucket with `le="0.3"` represents the 300-millisecond boundary.

In this MVC example, the scrape is handled on a server request thread, separate from the payment requests it observes. Recording can continue while the scrape is being assembled. Do not treat the entire response as one atomic snapshot of all meters. Also distinguish the scrape body from what Prometheus stores: target labels such as `job` and `instance` are generally attached by Prometheus during collection and need not appear in the raw endpoint response.

When a process restarts, the new process starts recording new totals. That is normal for process-local counters. Prometheus uses differences between scrapes to calculate rates. It cannot recover increments made after the previous good scrape if the process dies before they are collected. This is one reason metrics are suited to operational rates, not exact financial reconciliation.

### See It Yourself

Start the local application with the demo profile. Send one request for each outcome, then inspect the scrape body. The demo does not intentionally delay the gateway; it exercises the count and outcome paths, not a latency benchmark.

```bash
./mvnw spring-boot:run -Dspring-boot.run.profiles=metrics-demo
```

```bash
curl -sS -X POST http://localhost:8080/demo/orders/demo-1/authorization/500
curl -sS -X POST http://localhost:8080/demo/orders/demo-2/authorization/1500
curl -sS -o /dev/null -w '%{http_code}\n' \
  -X POST http://localhost:8080/demo/orders/demo-3/authorization/900

curl -fsS http://localhost:8080/actuator/prometheus |
  grep '^checkout_payment_authorization_seconds_'
```

Compare each outcome’s `_count` sample with a scrape taken before the requests. Then send the approved request again with a different order ID. The same approved series changes; no extra series appears for the new order. To see why, put a breakpoint at `sample.stop(outcomeTimer)` and inspect the selected timer’s `getId()` before stepping into `Timer.Sample.stop`.

**Key points**
- Registration builds meter state; recording updates it; scraping reads it.
- Timing uses a monotonic start and finish on the caller’s path.
- Prometheus sees cumulative measurements from each process, not individual requests.

## Keep the Signal When Traffic Grows

A meter can look excellent in development and be expensive in production. The typical failure is not that any single tag is large. It is that a tag creates a new meter and new series for every user, URL, exception message, or order. A *cardinality budget* is a limit on how many distinct label combinations you are willing to create for a metric.

```mermaid
flowchart TD
    L["Candidate tag"]
    B["Bounded values"]
    V["Useful for an operational decision"]
    M["Keep as a metric tag"]
    D["Keep in logs or traces"]
    L --> B
    B -->|Yes| V
    B -->|No| D
    V -->|Yes| M
    V -->|No| D
```

1. **Candidate tag** begins as a proposed way to split a metric, such as by outcome or order ID.
2. **Bounded values** asks whether you control a finite, small set of values. A `Yes` proceeds to the value test; a `No` sends the detail to **Keep in logs or traces**.
3. **Useful for an operational decision** asks what action the distinction changes. A `Yes` goes to **Keep as a metric tag**; a `No` goes to **Keep in logs or traces** rather than making every dashboard query pay for it.
4. **Keep as a metric tag** preserves a dimension such as `outcome`, which separates provider errors from normal declines.
5. **Keep in logs or traces** reserves request-specific detail for individual event records or request timelines. Keep it there only if it is useful and permitted by your data-handling rules.

The following is the wrong implementation. It counts failures, but every distinct order ID can create a new counter. The amount of data grows with business activity even if you never query individual orders in Prometheus.

```java
package com.example.checkout;

import io.micrometer.core.instrument.MeterRegistry;

public final class PerOrderFailureMetrics {
    private final MeterRegistry registry;

    public PerOrderFailureMetrics(MeterRegistry registry) {
        this.registry = registry;
    }

    public void recordFailure(String orderId) {
        registry.counter("checkout.payment.failures", "order.id", orderId)
                .increment(); // Wrong: each order ID can create a new meter.
    }
}
```

Replacing order IDs with a stable, nearly unique hash leaves cardinality nearly unchanged. Remove the order-derived tag rather than encoding it differently. Use the `error` timer from `PaymentAuthorizationService`: its completion count already answers how often gateway calls fail. If you are standardizing an existing metric whose outcome tag might come from multiple code paths, a registry filter can provide a second line of defense.

```java
package com.example.checkout;

import io.micrometer.core.instrument.config.MeterFilter;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class PaymentMeterLimits {
    @Bean
    MeterFilter limitAuthorizationOutcomes() {
        return MeterFilter.maximumAllowableTags(
                "checkout.payment.authorization", "outcome", 3,
                MeterFilter.deny()); // Refuse new outcome values after the cap.
    }
}
```

This filter limits distinct `outcome` values for matching meter names. It is not an allowlist for the three business outcomes, and it does not cap some other tag, such as `order.id`. A denied meter does not record useful data, so the filter can protect resources while hiding a mistake from the dashboard. Keep the fixed outcome mapping in the application and test the exported shape; treat the filter as a guardrail.

Bounded dimensions still multiply. Three outcomes, ten regions, and four providers allow up to 120 combinations before you account for application instances or histogram series. Every extra explicit bucket adds a bucket series per combination. Under sustained traffic, needless combinations can grow registry memory, enlarge scrape responses, and make Prometheus queries more expensive. Add a dimension because an operator needs to select or group by it, not because the field happens to be available.

### Aggregate counts, not instance averages

A *rate* is the estimated per-second increase of a cumulative counter over a window. Prometheus calculates it with `rate`. Use it on each source series before summing, so it can account for a reset on one instance without interpreting it as a change in the combined fleet.

A wrong fleet latency query computes each instance’s mean, then gives each mean equal weight. An instance handling one attempt gets the same say as one handling a thousand. An instance that did no work in the window can also contribute an undefined result.

```promql
avg(
  sum by (instance) (
    rate(checkout_payment_authorization_seconds_sum{application="checkout"}[5m])
  )
  /
  sum by (instance) (
    rate(checkout_payment_authorization_seconds_count{application="checkout"}[5m])
  )
)
```

For the weighted fleet mean, divide the sum of duration rates by the sum of completion rates. The units reduce to seconds per attempt. This estimates the completion-weighted mean for the selected population, but it does not tell you how many attempts missed the 300-millisecond threshold.

```promql
sum(rate(checkout_payment_authorization_seconds_sum{application="checkout"}[5m]))
/
sum(rate(checkout_payment_authorization_seconds_count{application="checkout"}[5m]))
```

For the actual threshold question, divide the rate of completions in the 300-millisecond bucket by the rate of all completions. That preserves the meaning of the target when you add or remove instances. Publish the same boundary on every instance included in the query. If some instances publish `_count` but not the selected bucket, they add to the denominator without contributing to the numerator.

```promql
sum(
  rate(checkout_payment_authorization_seconds_bucket{
    application="checkout",le="0.3"
  }[5m])
)
/
sum(
  rate(checkout_payment_authorization_seconds_count{
    application="checkout"
  }[5m])
)
```

The threshold ratio answers a latency question, not a success question. A provider that fails quickly can make the ratio look healthy. Pair it with an error ratio using the `_count` series with `outcome="error"` in the numerator and all completed attempts in the denominator. Keep the population consistent: if you instead want latency for approved attempts only, put `outcome="approved"` on both sides of the latency expression.

**Key points**
- Constrain tag values at the call site; registry limits are a fallback.
- Apply `rate` before summing and divide aggregated counts, not instance averages.
- Keep latency and failure ratios separate, and define each denominator explicitly.

## What Metrics with Micrometer Is NOT

```mermaid
flowchart LR
    Q["Question during an incident"]
    M["Fleet trend"]
    T["One request timeline"]
    A["Exact business record"]
    Q -->|"How often"| M
    Q -->|"Where did it wait"| T
    Q -->|"What was charged"| A
```

1. **Question during an incident** is the starting point. Choose evidence based on the question, not on the dashboard you already have open.
2. **Fleet trend** answers `How often`: metrics show whether errors or delays are widespread and when they began.
3. **One request timeline** answers `Where did it wait`: a trace follows a particular request through operations and services.
4. **Exact business record** answers `What was charged`: a durable payment record supports customer support and reconciliation.

### Not a timeline for one request

A histogram can establish that slow authorizations increased after a rollout. It cannot establish whether one order waited for a connection, spent time in a retry, or reached the provider quickly and waited there. Use a trace for the timeline and logs for selected event details. Do not add order IDs or trace IDs as metric tags to make the dashboard do that job.

### Not a ledger

A metric may never be scraped before a process exits. A gateway result may also be recorded before a later database operation fails. Neither the approved timer’s count nor its duration sum proves that an order was committed, settled, or charged exactly once. Use durable records written at the appropriate business boundary when exactness matters.

### Not an alert or proof that work is progressing

A meter produces measurements. An alerting rule decides when those measurements warrant attention. A dashboard that shows no errors might mean requests are healthy, traffic has stopped, the target cannot be scraped, or requests are stuck before completion. Those are different conditions. Scrape health, throughput, and in-flight work answer different questions from the timer’s error ratio.

**Key points**
- Use metrics for patterns, traces for timelines, and durable records for exact business facts.
- A completion timer cannot detect a stuck request on its own.
- Missing data and zero errors are different states.

## Putting It All Together

Start with a local test of the meter’s behavior. If the project does not already have JUnit Jupiter, add `org.springframework.boot:spring-boot-starter-test` with Maven scope `test`. `SimpleMeterRegistry` stores meters in memory and needs no monitoring server. Test the business outcomes and assert which timers changed. Do not assert that a call took a specific number of milliseconds on a test runner.

```mermaid
flowchart LR
    U["Test three outcomes"]
    S["Inspect the scrape"]
    Q["Check fleet queries"]
    A["Set alert conditions"]
    R["Recheck after rollout"]
    U --> S --> Q --> A --> R
```

1. **Test three outcomes** runs an approval, a decline, and an exception to verify that each completion updates exactly one timer.
2. **Inspect the scrape** verifies the real names, common tags, outcome values, and bucket boundaries exported by the running application.
3. **Check fleet queries** verifies how counts combine across instances, including what the queries show during restarts and quiet periods.
4. **Set alert conditions** uses the latency and error ratios with sufficient traffic, a sustained evaluation period, and a separate check for scrape failures.
5. **Recheck after rollout** measures the number of series, scrape size, and alert behavior under real traffic. Remove dimensions and buckets that are not helping anyone make a decision.

```java
package com.example.checkout;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class PaymentAuthorizationServiceTest {
    @Test
    void recordsExactlyOneCompletionForEachOutcome() {
        SimpleMeterRegistry registry = new SimpleMeterRegistry();
        try {
            PaymentAuthorizationService service =
                    new PaymentAuthorizationService(new DemoPaymentGateway(), registry);

            assertCounts(registry, 0L, 0L, 0L);

            assertTrue(service.authorize("test-approved", 500));
            assertCounts(registry, 1L, 0L, 0L);

            assertFalse(service.authorize("test-declined", 1_500));
            assertCounts(registry, 1L, 1L, 0L);

            assertThrows(IllegalStateException.class,
                    () -> service.authorize("test-error", 900));
            assertCounts(registry, 1L, 1L, 1L);

            assertEquals(3, registry.find("checkout.payment.authorization").timers().size());
        } finally {
            registry.close();
        }
    }

    private static void assertCounts(
            SimpleMeterRegistry registry, long approved, long declined, long error) {
        assertEquals(approved, count(registry, "approved"));
        assertEquals(declined, count(registry, "declined"));
        assertEquals(error, count(registry, "error"));
    }

    private static long count(SimpleMeterRegistry registry, String outcome) {
        return registry.get("checkout.payment.authorization")
                .tag("outcome", outcome)
                .timer()
                .count();
    }
}
```

The test checks application behavior, not Prometheus naming or Boot configuration. That is why the scrape check matters. Verify that the 300-millisecond bucket exists and that a change of order ID does not add a series. In deployed environments, restrict access to the management endpoint to the monitoring clients that need it. Exposure in `application.yml` makes the endpoint available over HTTP; it does not make that endpoint private.

For an alert, choose the minimum useful volume and the duration of a breach based on what an operator can act on. A single slow attempt out of two is mathematically a 50% miss rate, but it is a different incident from half of several thousand attempts missing the target. Treat a window with no completions as having no measured latency ratio, not as evidence of perfect latency. Check separately whether Prometheus can scrape the service and whether the service is getting work.

The checkout team’s dashboard now answers two defined questions: what fraction of completed payment attempts finish within 300 milliseconds, and what fraction end in errors? Both answers can be combined across instances without retaining a measurement for every order. When a customer needs help with a particular charge, the team goes to the payment record rather than trying to reconstruct it from counters.

**Key points**
- Test outcome recording in memory, then verify the real scrape separately.
- Restrict access to the scrape endpoint and watch its cost after rollout.
- Alert on signals with clear denominators, enough traffic, and a defined response.
