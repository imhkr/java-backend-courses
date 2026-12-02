# CloudWatch Logs, Metrics and Alarms

At 09:12, customers begin retrying checkout. The Java service is still running, and its CPU graph looks ordinary. The first useful question isn't “Is the server healthy?” It's “How many checkout attempts are failing, and what do those failures have in common?”

Before the incident, the service wrote exceptions to standard output. An engineer could find one stack trace if they knew which container to open, but they couldn't tell whether it represented one failure or a hundred. By the time they checked the next container, the first one had been replaced.

After the team changes the setup, every checkout attempt produces a searchable record with a request ID, an outcome, and an elapsed time. CloudWatch counts successful and failed attempts across containers. An alarm notifies the on-call engineer when enough recent one-minute periods show a high failure rate.

The engineer opens the alarm, finds the affected minutes, and searches the logs for failures. A request ID leads back to a specific attempt. The alarm answered *when to look*; the logs help answer *what happened*. Neither required opening a shell in a running container.

**Amazon CloudWatch is an AWS service that stores and queries operational logs, aggregates numeric measurements over time, and evaluates alarm rules that can notify you when those measurements indicate a problem.**

## Choose the Signal Before the Alarm

A *log event* is a timestamped record of something that happened. A *log group* is a named collection of related logs with shared settings such as retention. A *log stream* is a sequence of events from one source within the group. In this example, `/apps/checkout/prod` is the group, and each running container has its own stream. The group gives you one place to search even as containers come and go.

A *metric* is a numeric measurement that CloudWatch can aggregate over time. Its *namespace* is a naming boundary, and its *dimensions* are name-value pairs that identify the series. Use `Acme/Checkout` as the namespace and `Service=checkout, Environment=prod` as the dimensions. The metric names `CheckoutSucceeded` and `CheckoutFailed` distinguish the two series. A request ID belongs in a log field, not in a dimension: it helps you find an event but does not define a useful series.

An *alarm* evaluates measurements against a rule. A *period* is the time bucket for each evaluation point. Our rule uses the sum of each counter per 60-second period. It asks whether at least two of the most recent three evaluated points have a failure rate of 5% or more, with at least 20 attempts in each breaching period. That traffic floor is a deliberate paging choice: one failed attempt out of two deserves investigation, but this particular alarm does not page for it.

```mermaid
flowchart LR
    A["Checkout attempt"] -->|"Normal return or RuntimeException"| B["Completion event"]
    B --> C["Searchable log"]
    B --> D["Outcome counters"]
    D --> E["One-minute failure rate"]
    E --> F["Alarm"]
    F --> G["On-call notification"]
```
1. A **Checkout attempt** reaches the **Completion event** reporting path on a normal return or a caught `RuntimeException`.
2. The **Completion event** becomes a **Searchable log**, so you can inspect the request ID and failure type later.
3. The same **Completion event** supplies the **Outcome counters**, so log details and numeric measurements come from the same observation.
4. CloudWatch uses the **Outcome counters** to calculate the **One-minute failure rate** for the entire service, not an average of individual container rates.
5. The **Alarm** evaluates the **One-minute failure rate** over several points so one bad minute doesn't trigger a page.
6. On entry to the configured alarm state, an **On-call notification** tells an engineer to investigate.

Define the population before naming the metric. Here, an attempt starts when an admitted request enters checkout processing and ends when the method returns or throws a runtime exception. A client retry is another attempt. A request rejected by the load balancer, or a container killed before the method can record completion, is not in this population. Use an independent signal from outside the process to cover those failures.

Add counts before dividing. If one container reports one failure out of one attempt and another reports zero failures out of 99, the service failure rate is 1%, not the 50% you'd get by averaging their percentages. Summing outcomes also avoids publishing a separate metric series per container just to calculate a service-wide rate.

**Key points**
- Logs explain individual events; metrics summarize a defined population; alarms decide when to act.
- Sum failed and successful attempts across containers before dividing.
- A completion metric cannot measure attempts that never reach the completion code.

## Emit One Event Per Attempt

*Embedded Metric Format* (EMF) is a CloudWatch JSON format that combines log fields with instructions for extracting metric values. Instead of sending a log and making a separate `PutMetricData` call for each request, the service writes one JSON line to standard output. An Amazon ECS task running on Fargate uses the `awslogs` container log driver to deliver those lines to CloudWatch Logs. Fargate runs the task without you managing its underlying host.

The reporter below depends on Jackson 3. It receives a `JsonMapper` and a `PrintStream` through its constructor. It writes the request ID and error type as ordinary log fields, declares `Service` and `Environment` as dimensions, and emits both counters on every completion. Emitting an explicit zero for the other outcome means a healthy minute with traffic contains a failure sum of zero, rather than having no failure series point at all.

```java
package com.example.checkout;

import java.io.PrintStream;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import tools.jackson.databind.json.JsonMapper;

public final class CheckoutTelemetry {

    private final JsonMapper json;
    private final PrintStream output;
    private final String environment;

    public CheckoutTelemetry(JsonMapper json, PrintStream output, String environment) {
        this.json = json;
        this.output = output;
        this.environment = environment;
    }

    public <T> T record(String requestId, java.util.function.Supplier<T> checkout) {
        long started = System.nanoTime();
        T result;
        try {
            result = checkout.get();
        } catch (RuntimeException exception) {
            report(requestId, started, exception);
            throw exception;
        }
        report(requestId, started, null);
        return result;
    }

    private void report(String requestId, long started, RuntimeException failure) {
        long elapsedMs = (System.nanoTime() - started) / 1_000_000;
        try {
            emit(requestId, elapsedMs, failure);
        } catch (RuntimeException telemetryFailure) {
            System.err.println("checkout telemetry could not be serialized or written");
        }
    }

    private void emit(String requestId, long elapsedMs, RuntimeException failure) {
        var metrics = List.of(
                Map.of("Name", "CheckoutSucceeded", "Unit", "Count"),
                Map.of("Name", "CheckoutFailed", "Unit", "Count"));
        var directive = Map.of(
                "Namespace", "Acme/Checkout",
                "Dimensions", List.of(List.of("Service", "Environment")),
                "Metrics", metrics);
        var metadata = Map.of(
                "Timestamp", Instant.now().toEpochMilli(),
                "CloudWatchMetrics", List.of(directive));
        var event = Map.of(
                "_aws", metadata,
                "Service", "checkout",
                "Environment", environment,
                "event", "checkout.completed",
                "requestId", requestId,
                "elapsedMs", elapsedMs,
                "errorType", failure == null ? "none" : failure.getClass().getSimpleName(),
                "CheckoutSucceeded", failure == null ? 1 : 0,
                "CheckoutFailed", failure == null ? 0 : 1);
        output.println(json.writeValueAsString(event)); // Send raw JSON, without a log prefix.
    }
}
```

At the service boundary, call `telemetry.record(requestId, () -> checkoutService.placeOrder(command))` and return the result. Place this call where normal returns really mean success. If your application returns a declined outcome as a normal value, decide whether that counts as a failure and classify it explicitly. This small wrapper assumes application failures are runtime exceptions; it is not intended to classify JVM failures. Use a request ID generated or validated at your service boundary, and don't emit payment details, exception messages, or request bodies.

`System.nanoTime()` measures elapsed time without relying on the wall clock. `Instant.now()` supplies the wall-clock timestamp CloudWatch uses for the metric sample. `elapsedMs` is a log field, not a published latency metric. That lets you inspect timings during an incident without introducing another continuously published series. A telemetry exception should not replace the checkout result or its original exception. Note that `PrintStream` can suppress I/O exceptions, so this catch is not a delivery check.

Create the log group before starting the task and choose a finite retention period. These commands assume the AWS CLI is configured for your account and `us-east-1`, and that the group doesn't already exist.

```bash
export AWS_DEFAULT_REGION=us-east-1

aws logs create-log-group --log-group-name /apps/checkout/prod

aws logs put-retention-policy \
  --log-group-name /apps/checkout/prod \
  --retention-in-days 14
```

Add this `logConfiguration` to the `checkout` container definition in the ECS task definition. This is a fragment, not a complete task definition. The task execution role, which ECS uses for operations such as delivering container logs, needs `logs:CreateLogStream` and `logs:PutLogEvents` for the destination. The Java code does not need an AWS SDK dependency or AWS service permissions to print the event.

```json
{
  "logConfiguration": {
    "logDriver": "awslogs",
    "options": {
      "awslogs-group": "/apps/checkout/prod",
      "awslogs-region": "us-east-1",
      "awslogs-stream-prefix": "app",
      "mode": "non-blocking",
      "max-buffer-size": "10m"
    }
  }
}
```

```mermaid
flowchart LR
    A["Checkout caller"] --> B["CheckoutTelemetry"]
    B --> C["Raw JSON line"]
    C --> D["awslogs buffer"]
    D --> E["Checkout log stream"]
    D --> F["Dropped line if full"]
```
1. The **Checkout caller** passes the operation to **CheckoutTelemetry**, which records the result or rethrows the original runtime exception.
2. **CheckoutTelemetry** writes a **Raw JSON line** containing the outcome and metric instructions.
3. The **Raw JSON line** goes through container standard output into the **awslogs buffer**, so delivery can happen separately from checkout.
4. The driver sends buffered events to the **Checkout log stream** in `/apps/checkout/prod`.
5. If delivery falls behind and the buffer fills, **Dropped line if full** means a new event can be lost rather than making checkout wait for CloudWatch. Its metric values are lost too.

The explicit `non-blocking` mode is a trade-off, not a delivery guarantee. It protects the request path against backpressure from the log destination at the cost of losing observations during an outage or burst. The `10m` buffer consumes memory and only absorbs a finite burst. JSON encoding and writing to the local stream still happen on the caller's thread.

**Key points**
- A raw EMF JSON line can supply both searchable details and metric values.
- Emit explicit zeroes for the unused outcome when a request completes.
- Non-blocking delivery protects checkout but can lose both a log event and its metric samples.

## Under the Hood

The task definition establishes the log destination, delivery mode, and buffer before the Java process begins handling requests. The log group and its retention policy already exist. At application startup, construct `CheckoutTelemetry` with a configured `JsonMapper`, the process's `System.out`, and the environment name. Reuse that reporter; wiring it does not create a CloudWatch client, register metric series, or open an AWS connection from the JVM.

```mermaid
sequenceDiagram
    participant App as Checkout
    participant JVM as JVM output
    participant Driver as awslogs
    participant Logs as CW Logs
    participant Metrics as CW Metrics
    participant Alarm as CW Alarm
    App->>App: Serialize a classified completion as JSON
    App->>JVM: Print the JSON line
    JVM->>Driver: Write container stdout
    Driver->>Logs: Deliver log events
    Logs->>Logs: Store event in stream
    Logs->>Metrics: Extract two metric samples
    Alarm->>Metrics: Request period sums
    Metrics-->>Alarm: Return period sums
    Alarm->>Alarm: Evaluate metric math and alarm rule
```
1. On a normal return or a caught `RuntimeException`, **Checkout** builds and serializes the completion event on the request thread, then passes the JSON line to **JVM output**.
2. **JVM output** writes the serialized line to container standard output, which is collected by **awslogs**.
3. **awslogs** delivers log events to **CW Logs** separately from the request. A successful local write is not an acknowledgment from CloudWatch.
4. **CW Logs** stores the event in its stream, which makes the record available for searching.
5. **CW Logs** interprets `_aws.CloudWatchMetrics` and extracts two samples for **CW Metrics**. Invalid metric instructions can leave a searchable log without usable samples.
6. **CW Metrics** aggregates the samples by time and series identity. The alarm evaluates the resulting period statistics, not the original JSON lines.

In the JVM, the event is a map of fields. The metric directive is a nested map containing a list of metric definitions and a list of dimension sets. Here there is one dimension set with two names. `JsonMapper.writeValueAsString` encodes that structure into text, and `PrintStream.println` writes a line ending. `_aws` must be a field at the root of the JSON object. A logging layout that prepends a timestamp, or wraps the whole object in an escaped `message` string, changes what CloudWatch can parse as EMF.

Once the event reaches CloudWatch, the dimension set tells the extractor which top-level fields identify the series. The extractor uses `CheckoutSucceeded` and `CheckoutFailed` to find the numeric values and `_aws.Timestamp` to place the samples in time. In this example, all containers report the same metric names and dimensions. CloudWatch doesn't automatically derive a dimensionless rollup from the named dimension set. If you query without `Service` or `Environment`, you are asking for a different series.

At evaluation time, CloudWatch retrieves the two `Sum` statistics and computes a new time series with *metric math*, arithmetic over CloudWatch metrics. For a minute with 92 successes and eight failures, the total is 100 and `100 × 8 / 100` gives an alarm input of 8. With 19 successes and one failure, the input is 5. With 18 successes and one failure, the traffic gate returns zero: the denominator would be 19, but policy says not to page on that period.

CloudWatch evaluates a 60-second-period alarm every minute. `EvaluationPeriods=3` and `DatapointsToAlarm=2` make this a *two-out-of-three* rule: the breaching points need not be adjacent. Don't read it as “exactly the last three wall-clock minutes, no exceptions.” CloudWatch can retrieve additional older points when recent data is missing. If it has enough real points for the evaluation, it uses them rather than applying the missing-data policy. That distinction matters when log delivery is delayed.

An alarm has three states: `OK`, `ALARM`, and `INSUFFICIENT_DATA`. The names are about the rule and the evidence available, not the overall health of checkout. An SNS topic is a notification destination that forwards messages to its subscriptions. When this alarm enters `ALARM`, CloudWatch can publish to the configured topic. It does not send another SNS notification every minute just because the state stays `ALARM`.

### See It Yourself

Produce a known success in a disposable environment, then look for its request ID in CloudWatch Logs Insights, the service's log query tool. Use the same environment dimension in your metric query as in the emitted event. To inspect CloudWatch's numeric input independently of the alarm, choose a UTC interval covering the test and set `START` and `STOP` to its ISO 8601 boundaries.

```bash
aws cloudwatch get-metric-statistics \
  --namespace Acme/Checkout \
  --metric-name CheckoutSucceeded \
  --dimensions Name=Service,Value=checkout Name=Environment,Value=prod \
  --start-time "$START" \
  --end-time "$STOP" \
  --period 60 \
  --statistics Sum
```

Use the `prod` value only if that's the label the test deployment emits in its isolated account or Region; otherwise substitute the actual label. Give ingestion and extraction time before concluding that a point is absent. If the log appears but the metric does not, compare the original message's `_aws` structure, namespace, dimension set, and timestamp with the query. Also inspect the `AWS/Logs` namespace for the `EMFParsingErrors` and `EMFValidationErrors` metrics. If neither the log nor the metric appears, start at the task's log configuration and execution role.

**Key points**
- The JVM builds a JSON line at request completion; AWS performs extraction and alarm evaluation later.
- Namespace, metric name, and the exact dimension set identify the series to query.
- A searchable event, an extracted metric sample, and an alarm state change are separate things to verify.

## Build an Alarm You Can Trust

An alarm on a raw failure count confuses volume with reliability. Ten failures out of 10,000 attempts are different from ten out of 20. Start with the percentage, but pair it with an explicit minimum volume and a separate test for silence. Use notification actions only after you've decided what the person receiving the notification should do.

The following AWS CLI input defines the alarm without a notification destination, so it's suitable for testing the rule before attaching an action. The IDs `failed` and `succeeded` name the two input series. Only `rate` has `ReturnData` set to `true` because that's the expression the alarm watches. The *comparison operator* specifies how a value becomes breaching: here, a percentage equal to or greater than 5.

```json
{
  "AlarmName": "checkout-prod-high-failure-rate",
  "AlarmDescription": "At least 5 percent failed with at least 20 attempts per breaching period.",
  "ComparisonOperator": "GreaterThanOrEqualToThreshold",
  "Threshold": 5,
  "EvaluationPeriods": 3,
  "DatapointsToAlarm": 2,
  "TreatMissingData": "notBreaching",
  "Metrics": [
    {
      "Id": "failed",
      "MetricStat": {
        "Metric": {
          "Namespace": "Acme/Checkout",
          "MetricName": "CheckoutFailed",
          "Dimensions": [
            {"Name": "Service", "Value": "checkout"},
            {"Name": "Environment", "Value": "prod"}
          ]
        },
        "Period": 60,
        "Stat": "Sum"
      },
      "ReturnData": false
    },
    {
      "Id": "succeeded",
      "MetricStat": {
        "Metric": {
          "Namespace": "Acme/Checkout",
          "MetricName": "CheckoutSucceeded",
          "Dimensions": [
            {"Name": "Service", "Value": "checkout"},
            {"Name": "Environment", "Value": "prod"}
          ]
        },
        "Period": 60,
        "Stat": "Sum"
      },
      "ReturnData": false
    },
    {
      "Id": "rate",
      "Expression": "IF(failed + succeeded >= 20, 100 * failed / (failed + succeeded), 0)",
      "Label": "Checkout failure percent with traffic floor",
      "ReturnData": true
    }
  ]
}
```

```bash
aws cloudwatch put-metric-alarm \
  --cli-input-json file://checkout-alarm.json

aws cloudwatch describe-alarm-history \
  --alarm-name checkout-prod-high-failure-rate \
  --history-item-type StateUpdate
```

```mermaid
flowchart TD
    A["Retrieved expression points"] --> B["At least three real points?"]
    B -->|"Yes"| C["Use the three newest real points"]
    B -->|"No"| D["Use real points and apply notBreaching only as needed"]
    C --> F["Count breaching points"]
    D --> F
    F -->|"At least two"| G["ALARM"]
    F -->|"Fewer than two"| H["OK"]
```
1. CloudWatch considers the **Retrieved expression points**, which can include older periods. A low-traffic period that produces zero supplies a real point, not a gap.
2. With at least three real points, CloudWatch uses the three newest. Otherwise it uses the real points and applies `notBreaching` only as needed.
3. A real expression point breaches at five percent or higher. A slot filled under `notBreaching` does not breach.
4. At least two breaching points put the evaluated alarm in `ALARM`; fewer than two put it in `OK` for this configuration.

The diagram is for this configured rule after evaluation. A newly created alarm can initially show `INSUFFICIENT_DATA`. With `notBreaching`, missing evidence is not interpreted as a high failure percentage. It is also not proof of zero failures. Overnight inactivity and a broken log pipeline can look identical to this alarm. Use a *synthetic check*, a scheduled request from outside the service with its own success signal, to detect an unreachable checkout. Alert separately if the probe stops reporting when it should run.

When the rule behaves as intended, add `"AlarmActions": ["<your SNS topic ARN>"]` to the same alarm definition, replacing the placeholder with the topic's Amazon Resource Name, and reapply the full definition. Confirm subscriptions that require confirmation and verify that the topic permits CloudWatch to publish. Attaching an action to an alarm already in `ALARM` is not a substitute for testing a new state transition. Test the whole route in the disposable environment: generate real checkout events, let the alarm cross its threshold, then check that a subscriber actually receives the notification.

For incident work, select the affected interval and group in Logs Insights before running the query. Here, `@timestamp` is the log event timestamp and `@logStream` is its source stream. Returning the request ID and error type gives you starting points without scanning or displaying payment information.

```text
fields @timestamp, @logStream, requestId, errorType, elapsedMs
| filter event = "checkout.completed" and CheckoutFailed = 1
| sort @timestamp desc
| limit 50
```

Use the alarm history to see which points affected evaluation, then widen the log interval if delivery was delayed or the streams disagree about time. A query's `limit` caps the returned rows; it does not stand in for selecting a narrow time range and only the necessary log groups. Under load, those choices matter to both query speed and scan cost.

**Key points**
- Page on a failure rate with an explicit traffic floor, not an unqualified failure count.
- Treat silence as a separate failure mode and observe it from outside the request process.
- Test data extraction, state transition, and SNS delivery as one path.

## What CloudWatch Logs, Metrics and Alarms Is NOT

```mermaid
flowchart TD
    A["Operational question"] -->|"Which request failed"| B["Search a log field"]
    A -->|"Is the service degraded"| C["Evaluate service metrics"]
    A -->|"Did the payment commit"| D["Read the system of record"]
    A -->|"Can customers reach checkout"| E["Run an outside probe"]
```
1. Start with the **Operational question** instead of picking a CloudWatch screen first.
2. For **Which request failed**, **Search a log field** such as `requestId`; the identifier narrows the search without creating a metric series.
3. For **Is the service degraded**, **Evaluate service metrics** across enough requests and time to make the result actionable.
4. For **Did the payment commit**, **Read the system of record**, the authoritative store for payment state, because diagnostic output can be lost or repeated.
5. For **Can customers reach checkout**, **Run an outside probe** that can fail even when the checkout application emits nothing.

### Not a Dimensional Index for Every Request

A *high-cardinality dimension* has many distinct values, such as one value per request. With custom metrics, each distinct combination creates a separate series for each metric name. A request ID in a dimension set therefore creates many short-lived series and prevents the exact service-only query from matching those series. Large log volume costs money too, but adding the same identifier as a log field does not create a custom metric per request.

```text
Wrong EMF Dimensions: [["Service", "Environment", "requestId"]]
```

```text
Right EMF Dimensions: [["Service", "Environment"]]
Keep requestId as a normal top-level JSON field.
```

Avoid publishing the same outcome at several levels of detail without deciding which alarms need each level. With this schema, one environment produces two custom metric series for checkout. Adding a dimension with bounded values can be reasonable when you have an operational question for each value. Adding tenant IDs to a fleet-wide paging metric is usually not that case.

### Not a Synchronous Request Dependency or a Ledger

A direct AWS SDK for Java v2 call is useful for a scheduled publisher that already aggregates measurements and owns a retry policy. A blocking network call inside every checkout attempt is a poor default. It couples checkout latency and request concurrency to the metric endpoint. When that endpoint is slow, waiting callers accumulate and retries can amplify load precisely when they should not.

```java
package com.example.checkout;

import software.amazon.awssdk.services.cloudwatch.CloudWatchClient;
import software.amazon.awssdk.services.cloudwatch.model.PutMetricDataRequest;

public final class BlockingCheckoutMetrics {

    private final CloudWatchClient client;

    public BlockingCheckoutMetrics(CloudWatchClient client) {
        this.client = client;
    }

    public void record(PutMetricDataRequest measurement) {
        client.putMetricData(measurement); // Wrong on the checkout request thread.
    }
}
```

That example uses the AWS SDK v2 `software.amazon.awssdk:cloudwatch` artifact. For this service, the right path is the `CheckoutTelemetry` wrapper and a bounded log driver buffer. If you'll exceed the logging budget, consider aggregating counts before publishing instead of sampling completion events without adjusting the metric design. Decide how you'd observe queue saturation or publisher failure before trusting that new path.

Neither route gives an exact, durable history of orders. Non-blocking output can drop events, a process can die before emitting an event, and a client can retry after the server committed. For questions about committed payments, query the authoritative payment records or use a dedicated audit design with persistence and access controls appropriate to that purpose.

### Not Proof of Health from a Green State

An `OK` failure-rate alarm means that this rule did not find enough breaching points. It might mean checkout is working, fewer than 20 attempts arrived per minute, or the telemetry path went silent and missing points were treated as non-breaching. Writing `"TreatMissingData": "notBreaching"` and then treating `OK` as an availability check is the mistake. Keep the setting for this low-traffic-aware percentage alarm, but give reachability and missing probe data their own rules.

Don't send every investigative signal to the on-call destination. A query or dashboard can hold details such as common error types and slow requests. Reserve a page for a condition the recipient can act on, with a link or instructions to find the alarm history, query the log group, and check the independent probe.

**Key points**
- Keep request-level identifiers in logs and bounded service attributes in metric dimensions.
- Keep blocking metric publication off the checkout request path.
- Use authoritative data for payment state and independent evidence for availability.

## Putting It All Together

Roll this out by verifying one layer at a time. In a disposable environment, send successful and failing requests and look at the original stored JSON. Check the log group, the requested retention, and the dimension values. Then retrieve the two metric sums for the same period. Don't start with the pager: if the metric is missing, testing the notification first won't tell you where the path broke.

```mermaid
flowchart LR
    A["Send test attempts"] --> B["Check stored events"]
    B --> C["Check minute sums"]
    C --> D["Verify alarm and SNS"]
    D --> E["Investigate from history"]
    E --> F["Confirm recovery"]
```
1. **Send test attempts** with controlled outcomes and enough traffic to exercise the configured floor.
2. **Check stored events** for the expected request IDs and outcomes before checking the derived measurements.
3. **Check minute sums** against the sent traffic, accounting for minute boundaries and any delay in ingestion.
4. **Verify alarm and SNS** by causing a real transition to `ALARM` and confirming receipt at the destination.
5. **Investigate from history** by identifying the breaching points and querying logs from the same time window.
6. **Confirm recovery** by restoring successful traffic, observing the return to `OK`, and checking that the outside probe also succeeds.

For a concrete acceptance case, put 18 successes and two failures in each of two consecutive, completed one-minute periods. Each has 20 attempts and a 10% failure rate. Once both points are available to the evaluator, the two-out-of-three rule can enter `ALARM`. Then send at least 20 successes and no failures in each of three subsequent periods to verify recovery as the breaching points leave the window. Compare the period sums with your test schedule rather than assuming timestamps landed exactly where you aimed.

Exercise the other failure mode too. In the disposable environment, stop the application or its log delivery. Confirm that silence is not labeled a high checkout failure rate. Then stop the app while keeping the external probe active and confirm that the availability notification arrives. These tests answer different questions: “Are observed checkouts failing?” and “Can a customer reach checkout at all?”

Use the following history query during drills and incidents. It returns recent state-update entries, which give you a starting time for the Logs Insights search.

```bash
aws cloudwatch describe-alarm-history \
  --alarm-name checkout-prod-high-failure-rate \
  --history-item-type StateUpdate \
  --max-items 10 \
  --query 'AlarmHistoryItems[*].[Timestamp,HistorySummary,HistoryData]'
```

Record the metric definition and notification destination with the service's deployment configuration. In the runbook, spell out the population, traffic floor, and missing-data policy. During the next incident, the on-call engineer should be able to read the alarm history, find the two affected periods, and query for the failing request IDs without rediscovering what the alarm measures.

**Key points**
- Verify raw events, metric sums, and notification delivery separately before trusting the complete path.
- Test breach, recovery, and silence; they exercise different behavior.
- Put the alarm's population and investigation steps in the runbook.
