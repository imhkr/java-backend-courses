# SLOs and Alerting

At 11:40, the engineer on call for `GET /quote` gets paged because one request failed. The caller retries, receives a price, and moves on. The engineer spends ten minutes establishing that nobody needs to intervene.

At 14:10, one of two application instances starts returning `503 Service Unavailable`. The same alert fires again. It sounds no different from the morning page, even though this time customers are retrying repeatedly and some give up.

The team replaces the raw error count with a promise it can measure: at least 99.9% of quote requests should succeed over the preceding 30 days. Now the engineer can distinguish one failure on a busy service from a failure on every fifth request.

The new page asks a different question: if requests keep failing at this rate, will the service spend its allowance for failures fast enough that someone should act now? A separate check covers the case where the service stops reporting altogether.

**A service-level objective (SLO) is a target for a measured service outcome over a stated time window.**

## Measure the Customer Outcome

A service-level indicator (SLI) is the measurement you compare with the objective. For the quote service, it is the fraction of eligible request attempts that succeed. An eligible attempt is a `GET` matched to the application's `/quote` route. A successful attempt returns a `2xx` HTTP status. Every other status on that route counts as bad. This route requires no input or authentication in the example, so the team does not need a separate category for expected client rejections.

Define eligibility before looking at the data. Requests for nonexistent routes do not belong in the denominator. A retry is a new attempt, not a correction to the previous result: `503` followed by `200` is one bad attempt and one good attempt. If the actual promise is that a caller eventually gets a quote within two seconds, attempt success is the wrong indicator. You need to observe the caller's whole operation, including retries.

```mermaid
flowchart LR
    A["HTTP attempts"] --> B{"Matched GET /quote?"}
    B -->|"No"| C["Outside the measure"]
    B -->|"Yes"| D{"Returned 2xx?"}
    D -->|"Yes"| E["Good attempt"]
    D -->|"No"| F["Bad attempt"]
    E --> G["Rolling 30-day result"]
    F --> G
```
1. **HTTP attempts** enter **Matched GET /quote?**, which selects the operation this objective covers.
2. A **No** goes to **Outside the measure**; an unrelated request cannot improve or worsen quote availability.
3. A **Yes** goes to **Returned 2xx?**. A **Yes** there makes it a **Good attempt**; a **No** makes it a **Bad attempt**.
4. Both **Good attempt** and **Bad attempt** contribute to the **Rolling 30-day result**: divide good attempts by all eligible attempts in the preceding 30 days.

A rolling window moves with the time of measurement; it does not reset on the first of the month. If the last 30 days contain 2,000,000 eligible attempts, a 99.9% objective allows 2,000 bad attempts. That allowance is the **error budget**. With 500 failures, the service has used 25% of that budget. The equivalent failure fraction is `500 / 2,000,000`, or 0.025%, so the measured success fraction is 99.975%.

This is a request budget, not an allowance for a fixed number of minutes offline. Five minutes at peak traffic can cost more than an hour overnight. A period with no requests does not prove success: there is nothing to divide by. Agree with the service owner on what to do when the budget runs low, such as deferring a risky migration while you fix a source of repeated failures. Otherwise the budget is just another number on a dashboard.

**Key points**
- Name the operation, the observation point, and the rule for a good attempt.
- Divide total good attempts by total eligible attempts over the stated window.
- An error budget is an allowance for bad outcomes, not a promise of zero failures.

## Instrument the Java Service

The demo measures requests at the application boundary. Spring Boot Actuator exposes operational data, and Micrometer records measurements inside the Java process. Its HTTP server timer records both duration and count. Availability uses the count, not the duration: you do not need to record a second counter in the controller.

Use this `build.gradle.kts` with Java 25 and a Gradle 9 release that supports it, such as Gradle 9.1 or later:

```kotlin
plugins {
    java
    id("org.springframework.boot") version "4.2.0"
}

repositories {
    mavenCentral()
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

dependencies {
    implementation(platform("org.springframework.boot:spring-boot-dependencies:4.2.0"))
    implementation("org.springframework.boot:spring-boot-starter-webmvc")
    implementation("org.springframework.boot:spring-boot-starter-actuator")
    runtimeOnly("io.micrometer:micrometer-registry-prometheus")
}
```

Put the application in `src/main/java/com/example/quote/QuoteApplication.java`. The constructor receives a configuration flag so you can run the same code in a healthy or failing mode. It is a local demonstration switch, not something a caller can set.

```java
package com.example.quote;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class QuoteApplication {

    public static void main(String[] args) {
        SpringApplication.run(QuoteApplication.class, args);
    }
}

@RestController
class QuoteController {

    private final boolean available;

    QuoteController(@Value("${quote.available}") boolean available) {
        this.available = available;
    }

    @GetMapping("/quote")
    public ResponseEntity<String> quote() {
        if (!available) {
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE)
                    .body("Quote unavailable"); // The HTTP status makes this attempt bad.
        }
        return ResponseEntity.ok("USD 18.50");
    }
}
```

Put the following in `src/main/resources/application.yml`. Prometheus is a monitoring system that periodically fetches, or *scrapes*, the endpoint. Keep that endpoint reachable by the scraper but not publicly exposed in production.

```yaml
quote:
  available: true

management:
  endpoints:
    web:
      exposure:
        include: prometheus
```

The distinction between an application result and a customer result matters. A gateway is a component that accepts a caller's request and forwards it to the service. If its deadline expires, it can return an error even when Java later completes the request with a `200`. The runnable demo has no gateway; the diagram shows where the same measurement sits after you deploy one.

```mermaid
flowchart LR
    C["Caller"] --> G["Gateway"]
    G --> Q["Quote service"]
    G --> T["Gateway timeout"]
    Q --> R["Request timer"]
    R --> P["Prometheus"]
```
1. **Caller** sends the request to **Gateway**, the entry point the caller can observe.
2. **Gateway** forwards it to **Quote service**. If the gateway stops waiting first, it produces a **Gateway timeout** for the caller, even if the forwarded request finishes later.
3. **Quote service** updates its **Request timer** from the outcome it observed, not from the gateway's response.
4. **Prometheus** scrapes the **Request timer** data. It cannot reconstruct a gateway timeout from a successful application response.

If you promise availability at a public endpoint, prefer measuring at the gateway when it can distinguish the route and record responses and timeouts. Keep the application metric for diagnosis. Do not add gateway attempts to application attempts: the same customer request can appear in both sets of counts.

**Key points**
- Use the existing HTTP timer count for application-side availability.
- Measure at the boundary where the promise applies; a Java `200` does not guarantee a caller received one.
- Keep the metrics endpoint private without blocking the scraper.

## Under the Hood

At startup, Boot configures an `ObservationRegistry`, which coordinates the lifecycle of an observation, and a `PrometheusMeterRegistry`, which holds measurements in a form the Prometheus exporter can read. The servlet application has a `ServerHttpObservationFilter` in its request filter chain. A filter is code the servlet container calls around request handling. These objects are set up once; the individual request observations are created as traffic arrives.

For this synchronous controller, Tomcat runs the filter and the controller on the request-handling thread. The filter starts an observation with a `ServerRequestObservationContext` that holds the servlet request and response. Micrometer's `DefaultMeterObservationHandler` starts a `Timer.Sample`, which captures a time from the meter registry's clock. Starting that sample does not yet increment any counter: the final status and even the matched route are not known.

`DispatcherServlet` delegates route selection to Spring MVC's handler mappings. `RequestMappingHandlerMapping` matches `/quote` and the mapping infrastructure supplies the matched route pattern to the observation context. A pattern is the declared route, such as `/orders/{id}`, rather than a particular request path such as `/orders/7281`. That distinction limits how many separate measurements a route can create.

Spring MVC invokes `QuoteController.quote()`. Its `HttpEntityMethodProcessor` handles the returned `ResponseEntity`, including setting the servlet response status. When the filter stops the observation, `DefaultServerRequestObservationConvention` supplies measurement labels including `method`, `uri`, and `status`. `DefaultMeterObservationHandler` looks up or registers the corresponding timer and records the elapsed duration. Recording it adds one to the timer's count.

```mermaid
sequenceDiagram
    participant T as Tomcat
    participant F as Filter
    participant M as MVC
    participant R as Meters
    participant A as Actuator scrape endpoint
    participant P as Prom
    T->>F: Dispatch GET /quote
    F->>R: Start timing
    F->>M: Continue request
    M-->>F: Route and response are known
    F->>R: Stop and record timing
    F-->>T: Return from filter
    Note over A,P: Independent scrape
    P->>A: GET /actuator/prometheus
    A->>R: Read metrics
    R-->>A: Supply metrics including cumulative counts
    A-->>P: Return metrics exposition
```
1. **Tomcat** dispatches `GET /quote` through **Filter**, the `ServerHttpObservationFilter`.
2. **Filter** starts the observation. **Meters** represents Micrometer's handler and registry; the handler starts a timing sample without recording a completed attempt.
3. **Filter** continues the chain to **MVC**, which matches the route and invokes the controller.
4. **MVC** returns control to **Filter**. The observation context now contains the route pattern, and the servlet response has the status.
5. **Filter** stops the observation. **Meters** records the duration and increments the count for that set of labels.
6. **Filter** returns to **Tomcat**. This is a return from a Java call, not a guarantee that the caller received the response.
7. Independently, **Prom**, the Prometheus process, makes an HTTP request to Actuator's scrape endpoint, which reads **Meters**.
8. **Meters** supplies the cumulative counts for the HTTP response. **Prom** stores the numerical samples for later queries.

A meter is identified by its name and tags, Micrometer's term for key-value labels. Requests with the same meter identity update the same timer in that process. A `200` and a `503` on `/quote` update different timers. The first request with a particular label set can create its timer, so a new instance that has never returned a `503` usually has no `503` time series. A time series is a sequence of timestamped values for one metric name and label set.

The scrape is a separate HTTP request, not a callback on the quote request thread. Actuator's `PrometheusScrapeEndpoint` reads the registry, and the count appears as `http_server_requests_seconds_count`. Prometheus adds target labels such as `job` and `instance` and stores the samples in its time-series database. No alert rule runs in the Java process. Prometheus evaluates rules on its own schedule using the samples it has stored, so a request, a scrape, and an alert evaluation can all happen at different times.

This model has two costs. First, each extra label value can multiply the number of timers and stored series; never use user IDs or raw request paths as metric labels. Second, a scrape observes cumulative state, not individual requests. If an instance records failures and exits before its next scrape, the scraper may never see those failures.

### See It Yourself

Start the app with `gradle bootRun`. Compare the quote timer before and after a request:

```bash
curl -fsS http://127.0.0.1:8080/actuator/prometheus \
  | grep -F 'http_server_requests_seconds_count{' | grep -F 'uri="/quote"'

curl -i http://127.0.0.1:8080/quote

curl -fsS http://127.0.0.1:8080/actuator/prometheus \
  | grep -F 'http_server_requests_seconds_count{' | grep -F 'uri="/quote"'
```

On a fresh process the first search may have no match. After the request, look for `status="200"` and a count of one if that was the only quote request. Restart with `QUOTE_AVAILABLE=false gradle bootRun` and repeat to see the `503` series. For the Java call path, put a breakpoint in `DefaultMeterObservationHandler.onStop` and inspect the observation name and its low-cardinality key values, the labels intended for a bounded set of meter identities.

**Key points**
- The timer records on observation stop, after the route and response status are known.
- Each application process keeps its own counts; a restart starts new in-memory counts.
- A scrape samples cumulative state and can miss events that never reach a scrape.

## Alert on Budget Burn

Burn rate is the observed failure fraction divided by the allowed failure fraction. With a 99.9% objective, the allowed fraction is `0.001`. An observed failure fraction of 0.1% is a burn rate of `1`; 1% is a burn rate of `10`. Burn rate tells you how quickly you are using the budget at the current failure fraction, not how much budget remains.

Use two alert conditions. The fast condition requires burn above `14.4` over both the last hour and the last five minutes. The sustained condition requires burn above `6` over both the last six hours and the last 30 minutes. At even traffic, the boundary of the fast condition corresponds to about 2% of the 30-day budget spent in one hour (`14.4 × 1 / 720`). The sustained boundary corresponds to about 5% spent in six hours (`6 × 6 / 720`). With uneven traffic, actual spend depends on how many requests occurred in the measured window.

The long window measures enough history to put a burst in context. The short window asks whether it is still happening. Either pair can trigger the page. An hour-long window does not mean waiting an hour after the incident begins: the query includes the time before the incident, and severe failures can push the ratio past the threshold sooner.

```mermaid
flowchart LR
    A["Request counters"] --> B["Rate per series"]
    B --> C["Sum by job"]
    C --> D["Bad fraction"]
    D --> E["Burn rate per window"]
    E --> F["Fast pair"]
    E --> G["Sustained pair"]
    F --> H["Page condition"]
    G --> H
```
1. **Request counters** are the cumulative samples. **Rate per series** estimates increments per second for each counter and accounts for observed resets.
2. **Sum by job** combines instances separately for bad and total traffic. The job is the label identifying the monitored quote service.
3. **Bad fraction** divides the combined bad rate by the combined total rate, so each attempt has equal weight.
4. **Burn rate per window** divides each bad fraction by `0.001` to put every window on the same budget scale.
5. **Fast pair** checks the one-hour and five-minute rates. **Sustained pair** checks the six-hour and 30-minute rates. Each pair requires both of its rates to exceed its threshold.
6. Either pair can satisfy **Page condition**. The rule produces one service alert, not one per instance or window.

One tempting shortcut is to average the failure percentages of the instances. Suppose one instance serves 9,000 requests with no failures and another serves 1,000 with 10 failures. The average of the two percentages is 0.5%, but the service failure fraction is `10 / 10,000`, or 0.1%.

```bash
curl -fsSG http://127.0.0.1:9090/api/v1/query \
  --data-urlencode 'query=avg by (job) (
    1 - (
      sum by (job, instance) (rate(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote",status=~"2.."}[5m]))
      /
      sum by (job, instance) (rate(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote"}[5m]))
    )
  )' # Wrong: Gives equal weight to the instances that produce a ratio and drops those with no usable 2xx rate.
```

In `slo-rules.yml`, use **recording rules**, which save the result of an expression as a new time series. Compute `rate` before summing: otherwise, an instance reset can disappear inside an aggregate that is still increasing. Match the fallback zero to the label of the total traffic. This lets a healthy service with no bad-status series report zero burn without creating an unlabeled zero or pretending that an absent denominator is healthy.

```yaml
groups:
  - name: quote-slo
    rules:
      - record: quote:slo_burn_rate:5m
        expr: | # Right: Calculate rates before combining instances.
          (
            sum by (job) (rate(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote",status!~"2.."}[5m]))
            or on (job)
            0 * sum by (job) (rate(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote"}[5m]))
          )
          / sum by (job) (rate(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote"}[5m]))
          / 0.001
      - record: quote:slo_burn_rate:1h
        expr: |
          (
            sum by (job) (rate(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote",status!~"2.."}[1h]))
            or on (job)
            0 * sum by (job) (rate(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote"}[1h]))
          )
          / sum by (job) (rate(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote"}[1h]))
          / 0.001
      - record: quote:slo_burn_rate:30m
        expr: |
          (
            sum by (job) (rate(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote",status!~"2.."}[30m]))
            or on (job)
            0 * sum by (job) (rate(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote"}[30m]))
          )
          / sum by (job) (rate(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote"}[30m]))
          / 0.001
      - record: quote:slo_burn_rate:6h
        expr: |
          (
            sum by (job) (rate(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote",status!~"2.."}[6h]))
            or on (job)
            0 * sum by (job) (rate(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote"}[6h]))
          )
          / sum by (job) (rate(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote"}[6h]))
          / 0.001
      - alert: QuoteAvailabilityBudgetBurn
        expr: |
          (
            (quote:slo_burn_rate:1h > 14.4)
            and on (job)
            (quote:slo_burn_rate:5m > 14.4)
          )
          or on (job)
          (
            (quote:slo_burn_rate:6h > 6)
            and on (job)
            (quote:slo_burn_rate:30m > 6)
          )
        labels:
          severity: page
        annotations:
          summary: "Quote API availability budget is burning too fast"
```

Rules in this group run in order, so the alert evaluates after the four recordings. The comparisons filter out series that do not exceed the threshold. Do not add the PromQL `bool` modifier: it preserves false matches as zero-valued samples, and an alert expression activates on the presence of a result, not on whether its value is nonzero. There is no `for` hold in this rule; a matching evaluation can fire because the two windows already enforce the intended crossing condition.

Use `increase` over the full 30 days for the compliance view, not an average of the short-window burn rates. It estimates the number of counter increments over that period; like `rate`, it works from scraped samples rather than an exact request ledger.

```bash
curl -fsSG http://127.0.0.1:9090/api/v1/query \
  --data-urlencode 'query=1 - (
    (
      sum by (job) (increase(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote",status!~"2.."}[30d]))
      or on (job)
      0 * sum by (job) (increase(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote"}[30d]))
    )
    /
    sum by (job) (increase(http_server_requests_seconds_count{job="quote-api",method="GET",uri="/quote"}[30d]))
  )'
```

A query with `[30d]` does not guarantee 30 days of coverage. Retain enough samples and check coverage before calling the result a 30-day compliance measurement. During a new rollout, show how much history exists rather than presenting a partial window as a full one.

**Key points**
- Burn rate is the failure fraction divided by the allowed failure fraction.
- Sum per-series rates and divide the totals; never average instance percentages.
- Pair long and short windows so you can page on meaningful spend and clear after recovery.

## What an SLO Is NOT

The same empty chart can mean the scraper failed, traffic stopped, or the selected counter was never created. The action depends on which happened.

```mermaid
flowchart LR
    A["Quote alert view"] --> B{"Usable measurements?"}
    B -->|"No"| C["Check scrape and outside probe"]
    B -->|"Yes"| D{"Enough traffic to judge?"}
    D -->|"No"| E["Review counts and probe"]
    D -->|"Yes"| F["Use burn rate and investigate"]
```
1. Start at **Quote alert view** and ask **Usable measurements?** Check that the scraper can reach the service and that relevant samples exist.
2. If **No**, go to **Check scrape and outside probe**. A probe is a scheduled request from outside the application that checks what a caller can observe.
3. If **Yes**, ask **Enough traffic to judge?** One failure in one request has a large fraction but tells you little about the breadth of the issue.
4. If **No**, **Review counts and probe** to distinguish an isolated request from a persistent fault. If **Yes**, **Use burn rate and investigate** the impact, then look for its cause.

### A customer contract

A service-level agreement (SLA) is an agreement with a customer; it can specify consequences if the provider misses a commitment. The SLO here is an operational target for the team. Even if the percentage is the same, this metric excludes requests that never reach a matched application route. You cannot use it as evidence that you met a contract measured from the public endpoint.

### Proof that silence means success

If the denominator is missing, the burn expression returns no series. If the measured rates are both zero, the ratio is undefined. Neither is a healthy result. Avoid filling the chart with zero just to draw an unbroken line:

```bash
curl -fsSG http://127.0.0.1:9090/api/v1/query \
  --data-urlencode 'query=quote:slo_burn_rate:5m or vector(0)' # Wrong: Adds an unlabeled zero, even if data is missing.

curl -fsSG http://127.0.0.1:9090/api/v1/query \
  --data-urlencode 'query=(up{job="quote-api"} == 0) or absent(up{job="quote-api"})' # Right: Check scrape failure separately.
```

Prometheus writes `up=0` when a configured target scrape fails. The `absent` branch also detects when no `up` series for the job is visible. It will not identify one disappeared target if others remain. Use a caller-side probe as well: an actuator scrape can succeed while every quote fails. Conversely, when all quote processes are down, application counts cannot increase to report the failures.

A newly created bad-status series needs at least two samples for `rate`, and the first observed value is a baseline. In a low-volume service that can hide the first bad attempt. Do not silently put a minimum-traffic gate on the page and call the problem solved. If you gate the request-ratio alert, decide explicitly what will detect a persistent fault during quiet periods.

### A diagnosis or a page per instance

A burn alert tells you affected requests are accumulating too quickly. It does not tell you why. Compare the error fraction and request volume at the gateway and at the application, then break down by instance or zone to find where failures concentrate. A single broken instance can matter to the fleet, but twenty pages for twenty instances do not give the on-call engineer twenty independent actions.

**Key points**
- Match the observation boundary to the promise; an internal objective is not a customer contract.
- Missing telemetry, zero eligible traffic, and zero failures are different states.
- Page on customer impact and use instance-level signals to investigate it.

## Putting It All Together

Put `prometheus.yml`, `slo-rules.yml`, and `alertmanager.yml` in the same working directory. Prometheus evaluates the alert; Alertmanager receives alert state, groups related notifications, and routes them to a receiver. The local receiver below has no delivery integration. It lets you inspect incoming alerts without paging anyone.

```yaml
global:
  scrape_interval: 15s
  evaluation_interval: 30s

rule_files:
  - slo-rules.yml

alerting:
  alertmanagers:
    - static_configs:
        - targets:
            - "127.0.0.1:9093"

scrape_configs:
  - job_name: quote-api
    metrics_path: /actuator/prometheus
    static_configs:
      - targets:
          - "127.0.0.1:8080"
```

```yaml
route:
  receiver: local-inspection
  group_by: ["alertname", "job"]
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h

receivers:
  - name: local-inspection
```

Test the rule before you test delivery. In `slo-rules.test.yml`, feed Prometheus six hours of healthy traffic, one hour with two failures out of every 100 attempts, then five minutes of recovery. The long fast window still includes most of the incident at `7h5m`, but the short window is healthy. The incident is not large enough over six hours to qualify for the sustained branch.

```yaml
rule_files:
  - slo-rules.yml

evaluation_interval: 30s

tests:
  - interval: 1m
    input_series:
      - series: 'http_server_requests_seconds_count{job="quote-api",instance="one",method="GET",uri="/quote",status="200"}'
        values: "0+100x360 36098+98x59 41980+100x5"
      - series: 'http_server_requests_seconds_count{job="quote-api",instance="one",method="GET",uri="/quote",status="503"}'
        values: "0+0x360 2+2x59 120+0x5"
    alert_rule_test:
      - eval_time: 6h
        alertname: QuoteAvailabilityBudgetBurn
        exp_alerts: []
      - eval_time: 7h
        alertname: QuoteAvailabilityBudgetBurn
        exp_alerts:
          - exp_labels:
              job: quote-api
              severity: page
            exp_annotations:
              summary: "Quote API availability budget is burning too fast"
      - eval_time: 7h5m
        alertname: QuoteAvailabilityBudgetBurn
        exp_alerts: []
```

Check the files and start the processes in separate terminals with the Java app running:

```bash
promtool check config prometheus.yml
promtool test rules slo-rules.test.yml

alertmanager --config.file=alertmanager.yml
```

```bash
prometheus --config.file=prometheus.yml --storage.tsdb.retention.time=45d
```

For a live check, send a `GET /quote`, let Prometheus scrape at least two samples, then send more requests. Look at the target in Prometheus and query `quote:slo_burn_rate:5m`. To check the failing path, start the app with `QUOTE_AVAILABLE=false`, send a request to create the bad-status series, and continue sending requests through multiple scrapes. The first `503` alone is not an end-to-end alert test. Separate the question “did a failure counter increase?” from “does rate data cross both thresholds?”

```mermaid
flowchart LR
    A["Rule test"] --> B["Live scrape"]
    B --> C["Prometheus fires"]
    C --> D["Alertmanager groups"]
    D -->|"Local: no notification"| I["Inspect alert in Alertmanager"]
    D -->|"If the paging receiver delivers"| E["On-call verifies impact"]
    E --> F["Mitigate and confirm recovery"]
```
1. **Rule test** checks that representative time series make the rule fire and clear. **Live scrape** then checks that the running Java service supplies those series with the expected labels.
2. **Prometheus fires** when the recorded rates satisfy either pair, and sends the alert to Alertmanager.
3. **Alertmanager groups** related alerts by alert name and job. In production it also sends the group to the configured receiver; the local example stops at inspection.
4. **On-call verifies impact** by checking the outside probe, request volume, and failure fractions before choosing a mitigation.
5. **Mitigate and confirm recovery** means checking that customers can get quotes again and that the short-window burn falls. An alert clearing is evidence, not the only recovery check.

Before enabling real pages, attach a runbook: a short set of checks and actions the on-call engineer can use. Give the alert one owning team and verify delivery to that team's receiver with a controlled test. Include a link to the four burn windows, eligible request volume, and the independent probe. If the action is a rollback, verify both the caller-visible success rate and the alert state afterward. A resolved page ends the immediate response; failures from the incident still count toward the rolling 30-day budget.

**Key points**
- Test rule transitions with controlled series before testing the live delivery path.
- Prometheus decides when to fire; Alertmanager decides how and where to notify.
- Verify recovery where customers observe it and keep accounting for the budget already spent.
