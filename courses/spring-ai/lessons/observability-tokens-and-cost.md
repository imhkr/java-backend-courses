# Observability, Tokens and Cost

Your order-support endpoint answers “Why hasn’t my package arrived?” Last week, most requests needed one model call. After a release that attaches more order history, the endpoint still returns `200 OK`, but the slowest requests take longer and the provider’s bill rises. The HTTP dashboard cannot tell you whether the model read more text, generated longer answers, or received more calls.

You add a timer around the AI call. Now you can tell that the delay is inside that call, but the timer still counts once when an HTTP client makes a second attempt. An *attempt* is one try at sending a request to the provider. One call in your Java code is not necessarily one attempt on the network.

Next, you read the usage attached to the provider’s response. A *token* is a chunk of input or output counted by the model’s tokenizer, which turns text into units the model can process. Tokens are not words. An invoice may also distinguish categories such as ordinary input and input served from a provider cache, even when both appear in the prompt’s reported usage.

After the next release, you can tell three different stories: what the customer experienced, what usage the application received, and what the provider charged. They have different evidence. Keeping them separate is what lets you diagnose a slow request without guessing at the bill.

**AI observability is the practice of measuring model operations, recording the usage they report, and connecting those signals to customer experience and spend without treating them as interchangeable.**

## Measure Three Different Things

Start with the question you’ll be asked during an incident: “Is the endpoint slow, and are we paying for work the customer never received?” Answer it at three boundaries. At the **feature boundary**, measure from the start of the Java operation to the result the caller gets. At the **model boundary**, measure the invocation of a particular model adapter. At the **billing boundary**, use the provider’s usage export or invoice to determine what was charged. The three boundaries overlap, but none can stand in for the others.

```mermaid
flowchart LR
    Feature["Feature operation"] --> Model["Model invocation"]
    Model --> Attempt["Provider attempt"]
    Attempt --> Usage["Reported usage"]
    Attempt --> Billing["Provider billing"]
    Usage --> Estimate["Application estimate"]
```
1. **Feature operation** measures the work your application does to answer the customer. It invokes **Model invocation**, which covers the work inside the Spring AI model adapter.
2. **Model invocation** leads to a **Provider attempt**. If a lower layer retries, that same invocation can lead to another attempt without creating another feature operation.
3. A **Provider attempt** can return **Reported usage** with its response. If the response never reaches the application, the provider may have completed work that your application cannot count from that response.
4. A **Provider attempt** can also contribute to **Provider billing** under the provider’s charging rules. Billing is not derived from your application’s response counter.
5. **Reported usage** feeds an **Application estimate** when the usage categories match a rate card. That estimate does not overwrite **Provider billing**.

Use a **metric**, a numeric measurement aggregated across requests, to answer “Is this getting worse?” A timer records duration and a count of operations. With a histogram, which groups durations into buckets, you can estimate a percentile across instances: p95 is the duration at or below which roughly 95% of observed operations finished. Compare p95 with request volume and error rate; a fast failure can improve your latency chart while making the feature worse.

Use a **trace**, a record of the timed operations that belong to one request, to answer “Where did this request spend time?” A **span** is one timed operation in a trace. A trace may include spans for the HTTP request, the application feature, the chat client, and the model. When those spans are nested, don’t add their durations together: a parent’s elapsed time already includes time spent waiting for its children.

Use a **usage record**, a stored account of what a response reported, to answer “What did this application observe?” A counter can tell you how many prompt tokens the service saw over an interval. It cannot tell you which records were eligible for a discounted rate or whether an attempt that timed out was charged. A durable usage record gives you something to reconcile, meaning to compare against external billing and explain the differences. A metric is cheaper to retain and faster to query; an itemized record is more useful when finance asks why two totals differ.

**Key points**
- Measure customer latency, model invocations, and provider charges at separate boundaries.
- A model invocation is not an attempt counter, and a token counter is not an invoice.
- Use metrics to spot a change, traces to find where it happened, and usage records to investigate spend.

## Instrument One Feature

Give the feature a stable name, `order_help`, and keep its measurement separate from Spring AI’s model instrumentation. Use the OpenAI starter through the Spring AI BOM and add `spring-boot-starter-actuator`. Add `io.micrometer:micrometer-registry-prometheus` if you want to scrape metrics in Prometheus format. The example assumes one auto-configured `ChatClient.Builder` and a Micrometer `ObservationRegistry` in the application context. An **observation** is Micrometer’s lifecycle for an operation: handlers can turn its start, scope, error, and stop events into telemetry.

```yaml
spring:
  ai:
    openai:
      api-key: ${OPENAI_API_KEY}
      chat:
        options:
          model: ${ORDER_HELP_MODEL}

management:
  endpoints:
    web:
      exposure:
        include:
          - health
          - metrics
          - prometheus
```

Set `ORDER_HELP_MODEL` to a model your account can call. The name is configuration, not a price lookup. Expose these endpoints only on a protected management interface or network in production. Endpoint exposure makes them available over HTTP; it does not decide who should be allowed to read them. A tracing export path is a separate setup: metrics exposure alone does not send spans to a tracing backend.

```mermaid
flowchart TD
    Start["order_help observation"] --> Call["ChatClient call"]
    Call --> Response["ChatResponse"]
    Response --> Usage["Read usage"]
    Usage --> Allowed["Record bounded metrics"]
    Allowed --> Answer["Extract answer"]
    Answer --> Stop["Stop observation"]
    Call -->|Throws or returns null| Failure["Record feature error"]
    Usage -->|Throws| Failure
    Allowed -->|Throws| Failure
    Answer -->|Throws| Failure
    Failure --> Stop
```
1. The **order_help observation** starts before the **ChatClient call**, so the feature timer includes the model wait and the feature’s response handling.
2. The **ChatClient call** returns a **ChatResponse** on success. Keeping the response instead of asking only for text lets the feature inspect metadata.
3. **Read usage** looks in the **ChatResponse** metadata. **Record bounded metrics** records the counts supplied and distinguishes complete, partial, and missing reporting.
4. **Extract answer** reads the text from the same **ChatResponse**. Returning text closes the scope and reaches **Stop observation**.
5. If the **ChatClient call** throws or returns null, **Record feature error** attaches an exception to the feature observation before **Stop observation**; there is no returned response to record. If response handling throws, the observation also records the error. Any counters already incremented remain incremented.

```java
package com.example.orderhelp;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.observation.Observation;
import io.micrometer.observation.ObservationRegistry;
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.metadata.Usage;
import org.springframework.ai.chat.model.ChatResponse;
import org.springframework.stereotype.Service;

import java.util.Objects;

@Service
public class OrderHelpService {

    private final ChatClient chatClient;
    private final ObservationRegistry observations;
    private final MeterRegistry meters;

    public OrderHelpService(ChatClient.Builder builder,
                            ObservationRegistry observations,
                            MeterRegistry meters) {
        this.chatClient = builder.build();
        this.observations = observations;
        this.meters = meters;
    }

    public String answer(String question) {
        return Observation.createNotStarted("ai.feature", observations)
                .lowCardinalityKeyValue("feature", "order_help")
                .observe(() -> {
                    ChatResponse response = Objects.requireNonNull(chatClient.prompt()
                            .system("Answer order questions. Do not invent order facts.")
                            .user(question)
                            .call()
                            .chatResponse()); // Keep metadata as well as the answer.

                    recordUsage(response);
                    return response.getResult().getOutput().getText();
                });
    }

    private void recordUsage(ChatResponse response) {
        Usage usage = response.getMetadata().getUsage();
        Integer input = usage == null ? null : usage.getPromptTokens();
        Integer output = usage == null ? null : usage.getCompletionTokens();

        boolean hasInput = input != null && input >= 0;
        boolean hasOutput = output != null && output >= 0;
        String reporting = hasInput && hasOutput ? "complete"
                : hasInput || hasOutput ? "partial" : "missing";

        meters.counter("ai.feature.usage.responses",
                "feature", "order_help", "reporting", reporting).increment();

        if (hasInput && input > 0) {
            meters.counter("ai.feature.tokens", "feature", "order_help",
                    "direction", "input").increment(input);
        }
        if (hasOutput && output > 0) {
            meters.counter("ai.feature.tokens", "feature", "order_help",
                    "direction", "output").increment(output);
        }
    }
}
```

This example measures usage once per response returned to the feature. It does not count every provider attempt or every response consumed inside an orchestration loop. The `reporting` label describes the numeric fields visible to this code, not the completeness of provider billing. An adapter can represent unavailable usage with zero-valued fields. If that adapter does not preserve the distinction, two zeros do not prove that the provider reported zero tokens. When the distinction matters, capture a provider-specific presence signal at the adapter boundary and represent unknown usage explicitly in the stored record.

The `feature`, `direction`, and `reporting` labels have a deliberately small set of values. **Cardinality** is the number of distinct label values or combinations that a monitoring system must store. If you add an order ID, each order can create a new time series. That costs memory in the application and storage in the monitoring system, and it makes dashboards harder to query.

```java
package com.example.orderhelp;

import io.micrometer.core.instrument.MeterRegistry;

public final class UnboundedOrderMetrics {

    private final MeterRegistry meters;

    public UnboundedOrderMetrics(MeterRegistry meters) {
        this.meters = meters;
    }

    public void record(String orderId) {
        meters.counter("ai.order.requests", "order_id", orderId)
                .increment(); // Wrong: each order can create a new time series.
    }
}
```

The right version is the feature counter with `feature=order_help`. If you need to investigate one order, use an access-controlled support record and link it to an opaque correlation identifier where appropriate. Moving a value from a metric label into a trace makes it easier to query individual requests; it does not make that value safe to collect.

**Key points**
- Use `chatResponse()` when your application needs usage metadata as well as text.
- Count usage at a named boundary and say what that counter excludes.
- Keep metric labels bounded and leave customer identifiers out of them.

## Under the Hood

Follow the blocking call in `OrderHelpService`. There are three observation lifecycles in view: the one the application creates, the one around the chat client operation, and the one around the Spring AI model invocation. They describe different operations. A registry without the relevant handlers can still execute the feature; it just won’t produce the corresponding meters or spans.

```mermaid
sequenceDiagram
    participant Feature as Feature
    participant Client as ChatClient
    participant Advisors as Advisor chain
    participant Model as ChatModel
    participant API as Provider API
    Feature->>Feature: Start and scope feature observation
    Feature->>Client: Execute chatResponse
    Client->>Client: Start and scope client observation
    Client->>Advisors: Run synchronous advisor chain
    Advisors->>Model: Call with effective Prompt
    Model->>Model: Start and scope model observation
    Model->>API: Send request via provider client
    API-->>Model: Return response with usage if available
    Model->>Model: Map response, close scope, stop observation
    Model-->>Advisors: Return ChatResponse
    Advisors-->>Client: Return response after advisor processing
    Client->>Client: Close scope and stop client observation
    Client-->>Feature: Return ChatResponse
    Feature->>Feature: Record usage and extract text
    Feature->>Feature: Close scope and stop feature observation
```
1. **Feature** starts its observation and opens its scope, making the observation current on the calling thread. The registry supplies the configured handlers; the observation drives its own lifecycle.
2. **Feature** executes `chatResponse()`. **ChatClient** starts its observation and runs the synchronous advisor chain within that boundary.
3. The model-calling advisor passes the effective `Prompt` to **ChatModel**, which starts its model observation.
4. **ChatModel** sends a request via its provider client. The diagram shows one successful attempt; a retry below the model boundary can repeat this part without starting another model observation.
5. The **Provider API** returns a response. **ChatModel** maps its content and any available usage into Spring AI objects.
6. **ChatModel** closes its scope and stops its observation before returning the `ChatResponse` to the advisor chain.
7. The **advisor chain** finishes processing the response. **ChatClient** closes its scope and stops its observation before returning the response to **Feature**.
8. **Feature** records usage and extracts text before closing its scope and stopping its observation, so the feature timer includes that work.

At **startup**, Spring Boot creates the shared `ObservationRegistry` and configures handlers according to what’s on the classpath and enabled. An `ObservationHandler` participates in an observation’s lifecycle. With metrics configured, Micrometer’s `DefaultMeterObservationHandler` records timers using low-cardinality key values. With tracing configured, tracing handlers manage spans and their scope. Boot configures the model adapter and registers the prototype builder bean. The service receives a builder when it is constructed and builds its own `ChatClient` once. No prompt, token count, or per-request observation context exists yet.

At **request time**, `chatClient.prompt()` gives you a request specification. The `system(...)` and `user(...)` calls populate it. On the synchronous path shown here, `call()` selects the calling path and `chatResponse()` is the terminal operation that resolves the result. The client builds the request for its advisor chain. An **advisor** can change the request before the model call or inspect the response afterward. For example, if an advisor adds context, the model sees that expanded prompt, not just the string passed to `.user(question)`. This is one reason counting characters in the controller gives you a poor estimate of model input.

The client ultimately calls `ChatModel.call(Prompt)`. In this example the implementation is `OpenAiChatModel`. The `Prompt` carries messages and options; the adapter converts those into the provider request. It calls the provider and converts the result into a `ChatResponse` with generated content and `ChatResponseMetadata`. `ChatResponseMetadata.getUsage()` exposes the normalized `Usage` interface. This is a conversion from provider-reported input and output counts, not an instruction for Spring AI to tokenize the answer after the call. Normalization is useful for dashboards across models. Its cost is that the two numeric fields alone don’t describe every pricing category.

On the synchronous path, the calling thread runs the Java code in the diagram and waits for the provider response. The feature’s observation scope is current on that thread while the client and model open their scopes. With tracing enabled, that context lets a tracing handler attach child spans to their parent. If you dispatch the work to another executor, you must carry the observation context across the handoff if you want the same relationship. Merely starting two observations with similar names does not join their spans. Virtual threads change the cost of waiting; they do not turn a blocking request into a series of nonblocking observation events.

When the model returns successfully, its observation can expose response metadata to configured handlers before the stop event. When an exception escapes a measured operation, the observation can record it as an error. Each stop closes one measurement boundary, so the model timer excludes later feature work, and the feature timer includes it. The meter registry aggregates completed timings by meter identity and tags; it does not maintain a searchable history of every observation. If a trace was not sampled for export, you can still count operations with metrics, but you cannot recover that missing trace from the timer.

Contrast a returned response with a timeout. If the provider begins generation and the transport times out before the application receives a response, there may be a failed model timing and no response metadata. If a retry succeeds, the outer model invocation may appear successful. Without attempt-level telemetry, a timer on the model invocation alone won’t tell you which attempt failed.

### See It Yourself

Set a breakpoint in `OrderHelpService.recordUsage`, then set one in `OpenAiChatModel.call`. Send one request. At the model breakpoint, inspect the `Prompt` messages and options. At the usage breakpoint, inspect `response.getMetadata().getUsage()`. This lets you distinguish what Java sent to the adapter from what it learned after the provider responded. Use a development account and synthetic input so inspecting variables does not expose customer text.

If Actuator runs on `localhost:8080` and you have sent a request that completed, inspect the feature timer and discover the model meters registered in your application. If needed, supply the credentials for your management endpoint.

```bash
curl -fsS http://localhost:8080/actuator/metrics

curl -fsS \
  'http://localhost:8080/actuator/metrics/ai.feature?tag=feature:order_help'

curl -fsS \
  'http://localhost:8080/actuator/metrics/ai.feature.usage.responses?tag=feature:order_help'
```

The first command lists meter names; the other two query the feature meters defined in this lesson. A response counter will not exist until the code has recorded a response. Repeat the test with a controlled failure. The feature’s duration should still be captured when the applicable metrics handler is enabled; a failed call without a response should not add a usage response. If tracing is enabled, inspect the span timing as well. Compare parent and child durations rather than summing them.

**Key points**
- Boot wires the registry and handlers at startup; each invocation creates its own observation context.
- On the blocking path, observation scopes nest on the caller’s thread.
- Usage enters the application when the adapter maps the provider response, not when the timer stops.
- Retries and timeouts can change what the provider does without changing the number of outer model observations.

## Price What You Can Prove

A **rate card** is a versioned set of prices for specific usage categories. An application estimate needs the rate card that applies to the provider, model, and billing arrangement at the time of usage. It also needs counts whose categories match those rates. Two rates, input and output, are enough for a simple exercise. They aren’t enough if part of the input was read from a discounted cache or if the provider charges a separate fee for a tool. If the relevant categories are unavailable, either mark the estimate as using a stated assumption or leave it unresolved.

```mermaid
flowchart TD
    Usage["Usage record"] --> Match{"Counts match rate card"}
    Match -->|Yes| Estimate["Itemized estimate"]
    Match -->|No| Unknown["Unpriced record"]
    Estimate --> Reconcile["Reconcile by billing period"]
    Unknown --> Reconcile
    Billing["Provider export"] --> Reconcile
```
1. A **Usage record** brings observed counts and model identity to **Counts match rate card**, where the estimator checks that it has the rates and counts needed for the same categories.
2. If the answer is **Yes**, **Itemized estimate** multiplies each category’s count by its unit price, then adds the amounts.
3. If the answer is **No**, **Unpriced record** preserves the gap without pretending the work was free.
4. Both **Itemized estimate** and **Unpriced record** go to **Reconcile by billing period**. Estimates explain observed spend; unpriced records identify known gaps.
5. **Provider export** supplies the provider’s numbers for **Reconcile by billing period**. Compare the same account, project, and time window before investigating differences.

The wrong calculation multiplies the total count by the input rate. It has correct units and can still be badly wrong: at illustrative rates of $2 per million input tokens and $8 per million output tokens, 1,500 input tokens and 250 output tokens cost $0.005 as an estimate, not $0.0035. These numbers are examples, not a provider’s published rates.

```java
package com.example.orderhelp;

import java.math.BigDecimal;

public final class IncorrectTokenPrice {

    private IncorrectTokenPrice() {
    }

    public static BigDecimal estimate(long totalTokens, BigDecimal inputPerMillion) {
        return BigDecimal.valueOf(totalTokens)
                .multiply(inputPerMillion)
                .movePointLeft(6); // Wrong: output is priced at the input rate.
    }
}
```

Here’s the right calculation for the stated two-category case. Call this only when both counts are known, input and output are the only applicable categories, and the two rates match those counts. Keep the exact decimal result until you aggregate or display it. Rounding each small request to cents discards the data you need to explain a monthly total.

```java
package com.example.orderhelp;

import java.math.BigDecimal;
import java.util.Objects;

public final class TwoRateTokenPrice {

    private TwoRateTokenPrice() {
    }

    public static BigDecimal estimate(long inputTokens, long outputTokens,
                                      BigDecimal inputPerMillion,
                                      BigDecimal outputPerMillion) {
        Objects.requireNonNull(inputPerMillion);
        Objects.requireNonNull(outputPerMillion);
        if (inputTokens < 0 || outputTokens < 0
                || inputPerMillion.signum() < 0 || outputPerMillion.signum() < 0) {
            throw new IllegalArgumentException("Token counts and rates must be nonnegative");
        }

        BigDecimal inputAmount = BigDecimal.valueOf(inputTokens).multiply(inputPerMillion);
        BigDecimal outputAmount = BigDecimal.valueOf(outputTokens).multiply(outputPerMillion);
        return inputAmount.add(outputAmount).movePointLeft(6); // Price buckets separately.
    }
}
```

When you need a record that survives a restart, store the usage and the rate-card version with the estimate. Retain a provider request identifier if the provider supplies one and your access policy permits it. Keep the same event identifier when retrying a write, so a duplicate delivery doesn’t make the estimate grow twice. This example uses PostgreSQL for an application-side record; it does not store the prompt or the answer.

```sql
CREATE TABLE ai_usage_event (
    event_id uuid PRIMARY KEY,
    observed_at timestamptz NOT NULL,
    feature text NOT NULL,
    provider text NOT NULL,
    model text NOT NULL,
    provider_request_id text,
    input_tokens bigint CHECK (input_tokens >= 0),
    output_tokens bigint CHECK (output_tokens >= 0),
    rate_card_version text,
    estimated_usd numeric CHECK (estimated_usd >= 0),
    CHECK (
        estimated_usd IS NULL OR (
            rate_card_version IS NOT NULL
            AND input_tokens IS NOT NULL
            AND output_tokens IS NOT NULL
        )
    )
);
```

Make the failure policy explicit. A synchronous write makes a successful feature request wait for the database, and a database outage can turn working AI calls into failed requests. An asynchronous write keeps storage latency out of the immediate path, but a queue held only in process memory can disappear on restart. If these records drive chargeback, meaning internal allocation of spending, choose durable delivery and define how you measure recording lag and investigate missing events. If you only need a directional dashboard, the operational cost of itemized storage may not be justified. Neither design creates an atomic transaction with an external provider call: the process can fail after the provider does the work but before your usage record is committed.

**Key points**
- Price input and output separately, and add categories only when the counts support them.
- Use a rate-card version and preserve precision until aggregation.
- Unpriced usage is not free usage; reconcile estimates with the provider’s records.
- Decide whether a usage-recording failure should delay or fail the customer request.

## What AI Observability Is NOT

Before you add a field to telemetry, ask what decision it supports and who can see it. That question prevents three common misuses: treating telemetry as a transcript, a spending control, or a quality score.

```mermaid
flowchart TD
    Need["Operational question"] --> Diagnose["Debug one conversation"]
    Need --> Budget["Prevent overspend"]
    Need --> Quality["Check answer quality"]
    Diagnose --> Debug["Restricted debug workflow"]
    Budget --> Control["Admission control"]
    Quality --> Evaluation["Independent evaluation"]
```
1. **Operational question** is the starting point. Choose the branch based on what you need to learn or prevent, not on what is easiest to add to a dashboard.
2. **Debug one conversation** leads to **Restricted debug workflow** because inspecting content needs narrower access and retention than aggregating durations or counts.
3. **Prevent overspend** leads to **Admission control**, a decision to admit or reject work before sending a provider request.
4. **Check answer quality** leads to **Independent evaluation**, a check against facts or criteria outside the telemetry itself.

### Not a Transcript Archive

Prompt and response content can include names, private order data, internal instructions, and retrieved records. Leave content collection off in routine telemetry. If you must inspect one interaction, use a deliberate support workflow with access controls, bounded retention, and a reason to collect it. Check the exception path too: dumping an entire provider error body into a log can reveal data even if normal request logs contain only counters.

### Not a Budget Enforcement Mechanism

An alert that fires after a scrape interval cannot stop the requests already in progress. If the business needs a hard application-side spending limit, estimate and reserve a conservative amount before the call; settle it when usage becomes available. Apply the reservation across replicas, not separately in each process. Define what happens to reservations after ambiguous failures: releasing one after a timeout may admit more work even though the provider charged for the timed-out attempt. Use provider-side limits where available, and verify what those limits actually enforce.

### Not Proof of Answer Quality

A low-latency answer with a small token count can still invent a delivery date. A slower answer that asks for a missing order number may be correct. Use an independent evaluation with expected order facts to compare the two. Telemetry can show which version of the feature produced more lengthy or expensive calls; it cannot decide whether the extra words helped the customer.

**Key points**
- Keep routine telemetry free of prompt and response content.
- Enforce budgets before calls; use usage signals to review what happened afterward.
- Measure correctness independently of latency and cost.

## Putting It All Together

Roll out the instrumentation on one route and establish a baseline: feature calls, model invocations, latency, reported usage, and the fraction of responses without usable counts. Calculate tokens per reporting response alongside total tokens. If total input tokens doubled but requests also doubled, you have a different problem from a release that doubled the typical prompt. Check coverage before comparing averages: a change in which calls report usage can change the average without changing the workload.

```mermaid
flowchart TD
    Alert["Cost or latency rises"] --> Traffic{"Feature traffic changed"}
    Traffic -->|Yes| Normalize["Compare per feature call"]
    Traffic -->|No| Invocations["Check model calls and usage"]
    Normalize --> Invocations
    Invocations --> Coverage{"Usage coverage changed"}
    Coverage -->|Yes| Inspect["Inspect missing responses"]
    Coverage -->|No| Compare["Compare usage mix and rates"]
    Inspect --> Reconcile["Reconcile provider export"]
    Compare --> Reconcile
```
1. **Cost or latency rises** prompts you to check **Feature traffic changed** before concluding that a release made each request more expensive.
2. If **Yes**, **Compare per feature call** to separate volume growth from a change in behavior, then proceed to **Check model calls and usage**.
3. If **No**, go directly to **Check model calls and usage**. Compare invocations per feature call and input versus output counts to distinguish repeated calls from bigger prompts or answers.
4. **Usage coverage changed** asks whether the population included in those token measurements shifted. This includes checking for a jump in timeouts or a drop in responses with usable metadata.
5. If **Yes**, **Inspect missing responses** with error timings, traces, and any available attempt telemetry. Identify attempts that produced no application-visible usage, and use provider evidence where available to determine whether they contributed to spend.
6. If **No**, **Compare usage mix and rates**. More output at a higher unit price can raise spend even when the total token count stays flat.
7. Both branches end at **Reconcile provider export**. Find out whether the provider’s records support your explanation, or whether you still need to account for extra attempts, different pricing categories, or a mismatch in billing periods.

Before shipping the dashboard, exercise one ordinary response and one failed call. Then exercise the configuration you actually deploy. If it streams answers, measure **time to first token**, the time from starting the request to receiving the first generated content, separately from time to completion. A customer can see a partial answer even if the final usage-bearing response never arrives. Treat cancellation and absent usage as distinct from a successful stream with a zero count. If your application later adds extra model calls per feature, don’t assume that one terminal `ChatResponse` represents all of them.

For the order-support release, suppose feature traffic and model invocations per request are unchanged, usage coverage is stable, and input tokens per reporting response rose when you expanded the attached history. You now have a concrete hypothesis: the service is sending more input for the same customer question. Cap the history, evaluate whether the answers still meet your quality bar, and compare the same latency and usage measures after the change. Keep the provider export in the loop: it tells you whether reducing the input you observed also reduced what you paid.

**Key points**
- Compare volume, invocations per feature call, token mix, and usage coverage before blaming model price.
- Exercise failure and cancellation paths as well as successful responses.
- Treat an optimization as successful only when it improves the intended signal without sacrificing answer quality.
