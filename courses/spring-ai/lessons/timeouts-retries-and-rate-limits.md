# Timeouts, Retries and Rate Limits

At 9:00, your support dashboard asks a language model to turn a ticket into a three-sentence summary. An agent can still read the ticket if the summary is missing, but the dashboard has only three seconds to answer. On a quiet morning, the model call finishes before anyone notices it.

At 9:05, several agents open the same incident. The model provider starts sending HTTP `429`, meaning it is refusing requests for now. Each dashboard request sends another model request. When the provider gets slow instead of refusing outright, the server threads handling those dashboard requests stay occupied. Even agents opening unrelated tickets feel the slowdown.

After the fix, the application gives the summary a two-second budget, admits at most four summaries at once per application instance, and paces outgoing attempts. It tries a second time for one narrowly defined kind of failure, but only if that attempt can still fit. When the service returns an empty result, the dashboard can show the ticket without a summary. The sample does not turn every failure into an empty result; unhandled exceptions propagate.

The important change is that the application makes those decisions before it spends more time or sends more work. The provider still decides what it will accept. Your application decides what it can afford to wait for and what it will do when the answer does not arrive.

**An outbound resilience policy sets how long your application waits, which failed calls it may repeat, and how much work it admits at once and over time.**

## Give the Model Call a Budget

Start with the caller’s deadline: the point after which a result no longer helps. For the ticket dashboard, the three-second response target covers more than the model call. A two-second model budget leaves room for loading the ticket, building the response, and ordinary timing variation. Start the model budget at the beginning of the summary operation, not after you have already spent time preparing the prompt or waiting for permission to send it.

A timeout limits a particular wait. A connection timeout limits the wait to establish a new connection. A request timeout limits the wait associated with one HTTP request as defined by the transport. Neither, by itself, is a budget for the entire summary operation. That operation may include a first attempt, a pause, and a second attempt. An attempt is one application-level try at calling the model; a retry is any attempt after the first.

A rate limit bounds how often work may start. A concurrency limit bounds how much work may be in progress at once. One does not replace the other. Four concurrent calls can still send many requests per second if failures return quickly. Three starts per second can still leave many calls in progress if responses take a long time. The example uses both limits and rejects excess work instead of putting it in a queue.

```mermaid
flowchart TD
    Request["Summary request"] --> Budget["Start two-second budget"]
    Budget --> Slots["Check interruption and try concurrency gate"]
    Slots -->|Slot acquired| Check["Check remaining budget and interruption"]
    Slots -->|Busy or interrupted| Fallback["Ticket without summary"]
    Check -->|Enough time and not interrupted| Pace["Rate gate"]
    Check -->|Too little time or interrupted| Fallback
    Pace -->|Admitted| Model["Model attempt"]
    Pace -->|Rejected| Fallback
    Model -->|Timely nonblank result and not interrupted| Summary["Ticket with summary"]
    Model -->|Normal return but result not accepted| Fallback
    Model -->|First TransientAiException| Retry["Check budget and wait before retry"]
    Model -->|Second TransientAiException| Fallback
    Model -->|Other exception| Error["Propagate exception"]
    Retry -->|Wait completed| Check
    Retry -->|Too little time or interrupted| Fallback
```
1. **Summary request** starts the **Two-second budget** before trying to acquire a concurrency permit.
2. An interrupted caller or one that cannot acquire a permit gets the fallback without waiting.
3. Before each attempt, the service checks for interruption, checks the remaining budget, and tries the **Rate gate**. If any check fails, it returns the fallback without sending another call.
4. After a first `TransientAiException`, the service waits only if the delay and another attempt allowance fit. It keeps the permit and repeats the checks after the wait.
5. A timely, nonblank result is used unless the caller is interrupted. An exhausted transient retry falls back; an unhandled exception propagates. The service releases any acquired permit on exit.

Pick the fallback before you pick the retry settings. Omitting a summary is appropriate when the original ticket contains everything the agent needs. It is not appropriate when an AI result is required to complete an operation correctly. In that case, return an explicit failure or design a separate job that can finish after the request ends. Do not send a successful-looking response that silently skips required work.

**Key points**
- A connection timeout, an attempt timeout, and an operation deadline cover different waits.
- Concurrency limits in-flight work; rate limits starts, including retries.
- The right fallback depends on whether the model result is optional.

## Put the Policy in One Place

This example uses a synchronous, non-streaming OpenAI chat model through Spring AI. It assumes a Spring Boot application with `org.springframework.ai:spring-ai-starter-model-openai` managed by the `org.springframework.ai:spring-ai-bom`. The summary service accepts ordinary ticket text and returns `Optional<String>`: a present value is a usable summary, and an empty value tells the dashboard to show the original ticket alone.

Use one retry owner. Here, the summary service owns retries, so the Spring AI retry configuration allows one attempt, including the initial call. Configure a JDK `HttpClient` for Spring’s synchronous `RestClient`, with a connection timeout of 300 milliseconds and a request timeout of 650 milliseconds. These are starting values for this example, not recommendations for every model or deployment.

```yaml
spring:
  ai:
    openai:
      api-key: ${OPENAI_API_KEY}
      chat:
        options:
          model: ${OPENAI_CHAT_MODEL}
    retry:
      max-attempts: 1 # Count the initial attempt, not just retries.
```

Choose an `OPENAI_CHAT_MODEL` available to your account and measure it with representative tickets. The request-factory timeout is not an outer watchdog that can forcibly stop every phase of a blocking call. It supplies a transport limit; the service separately checks whether it should start another attempt or use a result.

```java
package com.example.summary;

import java.net.http.HttpClient;
import java.time.Duration;

import org.springframework.boot.restclient.RestClientCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.client.JdkClientHttpRequestFactory;

@Configuration(proxyBeanMethods = false)
public class ModelTransportConfiguration {

    @Bean
    RestClientCustomizer modelTransportTimeouts() {
        HttpClient httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(300))
                .build();
        JdkClientHttpRequestFactory requestFactory =
                new JdkClientHttpRequestFactory(httpClient);
        requestFactory.setReadTimeout(Duration.ofMillis(650));
        return builder -> builder.requestFactory(requestFactory); // Applies to Boot's RestClient builders.
    }
}
```

This customizer affects the auto-configured `RestClient.Builder` used for synchronous calls, not a separately constructed client or a reactive client used for streaming. If other integrations in the same application use Boot’s builder and need different limits, do not share this application-wide customizer with them unchanged. Set the policy on a dedicated client configuration instead.

```mermaid
flowchart LR
    Config["RestClientCustomizer"] -->|Sets request factory on| Builder["Boot RestClient.Builder"]
    Builder -->|Builds| HTTP["RestClient"]
    Service["TicketSummaryService"] --> Client["ChatClient"]
    Client --> Model["OpenAiChatModel"]
    Model --> API["OpenAiApi"]
    API -->|Makes synchronous call through| HTTP
    HTTP -->|Creates request through| Factory["JdkClientHttpRequestFactory"]
```
1. During configuration, the **RestClientCustomizer** sets the request factory on the **Boot RestClient.Builder**.
2. The builder creates the **RestClient** with that factory.
3. At runtime, **TicketSummaryService** uses **ChatClient** to prepare a prompt and request its content.
4. **ChatClient** calls **OpenAiChatModel**, which invokes **OpenAiApi**.
5. **OpenAiApi** uses the built **RestClient**. The client uses **JdkClientHttpRequestFactory** to create the HTTP request for that exchange.

The service uses a `Semaphore`, which holds a fixed number of permits. Each admitted operation borrows a permit until it has a result or gives up. The rate gate uses an `AtomicLong`, a value that threads can update conditionally without taking a lock. Successive timestamps stored by the gate are at least 350 milliseconds apart per service instance. It does not accumulate admission credits while idle. A thread can be paused between sampling the clock, winning admission, and sending the request, so those events need not be 350 milliseconds apart.

```java
package com.example.summary;

import java.time.Duration;
import java.util.Optional;
import java.util.concurrent.Semaphore;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicLong;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.retry.TransientAiException;
import org.springframework.stereotype.Service;

@Service
public class TicketSummaryService {

    private static final long BUDGET = Duration.ofSeconds(2).toNanos();
    private static final long ATTEMPT_ALLOWANCE =
            Duration.ofMillis(700).toNanos();
    private static final long START_GAP = Duration.ofMillis(350).toNanos();

    private final ChatClient chatClient;
    private final Semaphore activeSummaries = new Semaphore(4);
    private final AtomicLong lastStart = new AtomicLong(System.nanoTime() - START_GAP);

    public TicketSummaryService(ChatModel chatModel) {
        this.chatClient = ChatClient.create(chatModel);
    }

    public Optional<String> summarize(String ticketText) {
        long started = System.nanoTime();
        if (Thread.currentThread().isInterrupted() || !activeSummaries.tryAcquire()) {
            return Optional.empty();
        }

        try {
            for (int attempt = 1; attempt <= 2; attempt++) {
                if (Thread.currentThread().isInterrupted()
                        || !hasTime(started, ATTEMPT_ALLOWANCE)
                        || !tryStartAttempt()) {
                    return Optional.empty(); // No queue at either gate.
                }

                try {
                    String summary = chatClient.prompt()
                            .system("Summarize the support ticket in at most three sentences.")
                            .user(ticketText)
                            .call()
                            .content();

                    if (Thread.currentThread().isInterrupted()
                            || !hasTime(started, 1L)) {
                        return Optional.empty(); // A late answer is not useful.
                    }
                    return Optional.ofNullable(summary).filter(text -> !text.isBlank());
                }
                catch (TransientAiException failure) {
                    if (attempt == 2 || !waitBeforeRetry(started)) {
                        return Optional.empty(); // Retry only a provider error classified as transient.
                    }
                }
            }
            return Optional.empty();
        }
        finally {
            activeSummaries.release(); // Release on success, fallback, or exception.
        }
    }

    private boolean tryStartAttempt() {
        long previous = lastStart.get();
        long now = System.nanoTime();
        return now - previous >= START_GAP && lastStart.compareAndSet(previous, now);
    }

    private static boolean waitBeforeRetry(long started) {
        long delayMillis = ThreadLocalRandom.current().nextLong(360, 451);
        long delayNanos = Duration.ofMillis(delayMillis).toNanos();
        if (Thread.currentThread().isInterrupted()
                || !hasTime(started, delayNanos + ATTEMPT_ALLOWANCE)) {
            return false;
        }
        try {
            Thread.sleep(Duration.ofMillis(delayMillis));
            return true;
        }
        catch (InterruptedException failure) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    private static boolean hasTime(long started, long needed) {
        return BUDGET - (System.nanoTime() - started) >= needed;
    }
}
```

The 700-millisecond allowance is a scheduling estimate used to decide whether a new attempt is worth starting. It is not a promise that an attempt will finish in 700 milliseconds. The retry pause is backoff: a deliberate wait before sending again. The random part, called jitter, makes simultaneous failures less likely to turn into simultaneous retries. The range starts above the local rate interval, so a retry does not normally compete with its own previous start. It can still lose to a different request.

`TransientAiException` is Spring AI’s classification, not proof that the provider did no work. The sample retries only that exception. It does not catch every transport failure or turn authentication and configuration problems into an empty summary. In particular, it does not implement a retry policy that interprets `429` response headers. If you need that behavior, classify the HTTP response where its status and headers are available rather than guessing from exception text.

**Key points**
- Set Spring AI’s `max-attempts` to `1` when the service owns retries.
- Hold one concurrency permit across the operation; rate-check each attempt separately.
- An allowance decides whether to start an attempt; it does not cancel one already running.

## Under the Hood

At startup, Spring Boot supplies a `RestClient.Builder` and applies the `RestClientCustomizer`. The customizer installs a `JdkClientHttpRequestFactory` backed by one JDK `HttpClient`. Spring AI’s `OpenAiChatModel` uses `OpenAiApi`, which uses a `RestClient` for synchronous chat requests. The summary service constructs its `ChatClient` once over the injected `ChatModel`. The client, semaphore, and rate timestamp are shared by all requests using that service instance; the operation start time is not shared.

At runtime, the thread handling the dashboard request enters `summarize`. `System.nanoTime()` gives it an elapsed-time clock that does not depend on the current wall-clock date. `Semaphore.tryAcquire()` takes a permit without waiting. If enough time remains, the thread reads the last admitted start and uses `compareAndSet` to publish a new one. If two threads read the same old timestamp and both qualify, only one can replace it. The loser rejects immediately rather than waiting for another turn.

```mermaid
sequenceDiagram
    participant S as Summary
    participant C as ChatClient
    participant M as OpenAiChatModel
    participant A as OpenAiApi
    participant H as RestClient
    S->>S: Start budget and try to acquire a permit unless interrupted
    opt Permit acquired
        loop First attempt and at most one eligible retry
            S->>S: Check interruption, remaining budget, and rate admission
            alt All checks pass
                S->>C: Request content
                C->>M: Call with Prompt
                M->>A: Request chat completion
                A->>H: Execute synchronous HTTP request
                H-->>A: Return decoded response or throw
                A-->>M: Return completion response or propagate failure
                M-->>C: Return ChatResponse or propagate failure
                C-->>S: Return text or propagate failure
                alt First transient failure and retry delay plus allowance fit
                    S->>S: Wait with permit held
                    Note over S: Repeat the checks only if the wait completes
                else No retry
                    S->>S: Accept timely text, fall back, or propagate failure
                end
            else Any check fails
                S->>S: Fall back without another model call
            end
        end
        S->>S: Release permit in finally
    end
```
1. **Summary** takes a concurrency slot, checks remaining time, and checks the rate gate. If a check fails, there is no **ChatClient** call.
2. **Summary** calls `content()` on the synchronous response specification produced by **ChatClient**. Building the prompt specification alone does not send the HTTP request.
3. **ChatClient** sends a `Prompt`, containing the system instruction and ticket text, to **OpenAiChatModel** through the `ChatModel` interface.
4. **OpenAiChatModel** converts the prompt and model options into the provider request and calls **OpenAiApi** within its retry execution. The configured attempt count permits one attempt at this layer.
5. **OpenAiApi** uses **RestClient** to send the HTTP request. The configured request factory hands the exchange to the JDK HTTP client.
6. **RestClient** returns a response to **OpenAiApi** or propagates an error. On success, the response body is decoded into the provider response type; HTTP error handling can classify a failed response instead.
7. **OpenAiApi** passes the decoded completion or error to **OpenAiChatModel**. The model adapts a successful completion to Spring AI’s `ChatResponse`.
8. **OpenAiChatModel** returns the chat response or propagates the failure to **ChatClient**.
9. **ChatClient** extracts the generated text for **Summary**, or propagates the error without producing text.
10. **Summary** checks the result against the budget. For an eligible first failure, it waits and repeats the rate check and call sequence. When it returns or throws, it releases the slot.

The blocking path matters under load. The calling thread waits while `RestClient` performs the synchronous exchange. The JDK client manages the connection and exchange; the service does not create a worker for each attempt. A retry pause also keeps the logical operation and its permit occupied, even though no HTTP request is running during the pause. Using virtual threads can make blocked Java threads cheaper, but it does not create more sockets, more provider capacity, or more concurrency permits.

A response timeout is also not a statement about the provider. The local client can stop waiting after the provider has accepted or even completed the work. Transport cleanup cannot establish that the remote model stopped generating. If you repeat the request, the provider may execute and bill it again. For the same reason, the sample’s rate gate counts application starts, not confirmed provider receipts or low-level transport events.

Spring Framework’s declarative resilience has different boundaries. With `@EnableResilientMethods`, an eligible call through a Spring proxy can use `@Retryable` to repeat a method and `@ConcurrencyLimit` to bound method invocations. A proxy is the object that intercepts calls before delegating to the target method. A direct call from one method to another on the same target does not pass through that object. A `final` method is not advised by a class-based proxy, and a `final` class cannot be subclassed to make that proxy.

In Framework 7.1, `@Retryable(maxRetries = 1)` allows an initial call and one retry. Its `timeout` covers the initial call, delays, and retries; it does not replace transport timeouts or prove that remote work stops. `@ConcurrencyLimit` defaults to `BLOCK`, so callers wait for capacity. `REJECT` throws `org.springframework.resilience.InvocationRejectedException` when capacity is unavailable. Neither policy controls starts per second. The service uses explicit code so that holding a permit across both attempts, checking the budget before sleeping, and admitting each attempt are visible in one place.

### See It Yourself

Set breakpoints in `TicketSummaryService.summarize`, `OpenAiChatModel.call`, and `JdkClientHttpRequestFactory.createRequest`. Invoke the service once against a test endpoint and follow the caller thread. For a controlled transient failure, have the endpoint return HTTP `503` once, then a valid completion. Watch the same service invocation reach the request factory no more than twice, with only one Spring AI attempt per pass. Run timeout timing checks without suspending at breakpoints: debugger pauses consume the same elapsed-time budget.

```yaml
logging:
  level:
    org.springframework.web.client: DEBUG # Use temporarily with synthetic ticket data.
```

Inspect the outbound request timing alongside the service result. A small delay at the test endpoint lets you see the blocking wait; delaying beyond the configured timeout lets you inspect the actual exception your stack produces. Do not assume that a socket or request timeout has the same exception type as an HTTP error response.

**Key points**
- Startup builds the client and shared gates; each invocation computes its own remaining time.
- The synchronous caller waits for the HTTP exchange and any retry pause.
- Framework resilience, Spring AI retry, and the HTTP transport act at different boundaries.
- A local timeout does not establish that execution or billing stopped remotely.

## What Resilience Is NOT

### A Timeout Is Not Remote Cancellation

A parent handler can stop waiting for a result without stopping the thread or the outgoing exchange. For example, `CompletableFuture.orTimeout` completes the future exceptionally after the configured interval; it does not, by itself, interrupt the supplier passed to `supplyAsync`. Moving the blocking call to another thread without bounding that thread pool can shift the overload rather than remove it.

```java
package com.example.summary;

import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

public class TimeoutOnlySummary {

    private final TicketSummaryService summaries;

    public TimeoutOnlySummary(TicketSummaryService summaries) {
        this.summaries = summaries;
    }

    public CompletableFuture<Optional<String>> summarize(String ticketText) {
        return CompletableFuture.supplyAsync(() -> summaries.summarize(ticketText))
                .orTimeout(100, TimeUnit.MILLISECONDS); // The supplier may keep running.
    }
}
```

The useful alternative is to bound the actual transport and admitted work, as the service does. If the dashboard must stop waiting at a strict cutoff, use a deadline-aware boundary and a bounded executor for blocking work that can outlive the caller. Keep capacity charged to the operation until it really exits. Otherwise, every timeout can free an apparent slot while leaving real work running.

### A Retry Is Not a Default Response to Failure

Bad credentials and invalid requests need a fix, not backoff. A temporary server failure can justify another attempt for an optional text summary. A transport failure after sending the request is ambiguous: you may not know whether the provider accepted it. Be especially conservative when a model workflow can trigger an external action. An idempotency key is an identifier that a receiving system uses to recognize a repeated operation; adding one to a request does nothing unless that system supports and enforces it.

If the provider responds with `429` and a valid `Retry-After` header, the header tells you how long to wait before trying again. It can specify seconds or an HTTP date. Do not substitute a shorter local delay. If the requested wait plus the attempt allowance will not fit, return the fallback. When several callers share the same provider quota, you can apply that wait to admission for the affected quota instead of letting each request discover the limit independently.

```mermaid
flowchart TD
    Error["Failed attempt"] --> Status["Classify status and failure"]
    Status -->|Permanent or unsafe to repeat| Stop["Do not retry"]
    Status -->|Eligible to repeat| Delay["Choose delay"]
    Delay --> Fit["Check remaining budget"]
    Fit -->|Does not fit| Stop
    Fit -->|Fits| Wait["Wait for chosen delay"]
    Wait -->|Interrupted| Stop
    Wait -->|Delay elapsed| Recheck["Recheck remaining budget"]
    Recheck -->|Too little time| Stop
    Recheck -->|Enough time| Gate["Retry through rate gate"]
    Gate -->|Rejected| Stop
    Gate -->|Admitted| Retry["Start retry"]
```
1. A **Failed attempt** goes to **Classify status and failure**. Use the actual error type and response information available at that boundary.
2. If the failure is permanent or the operation is unsafe to repeat, **Do not retry**. Surface the failure or return the explicitly chosen fallback.
3. If the operation is eligible to repeat, **Choose delay** using backoff and jitter. For an eligible `429` with a valid `Retry-After`, respect the provider’s minimum wait.
4. **Check remaining budget** against the delay and an allowance for another attempt. If they do not fit, **Do not retry**.
5. If they fit, **Retry through rate gate** after the delay and recheck the budget. Capacity may have changed while you waited, so fitting the budget does not guarantee a send.

Retries multiply when more than one layer owns them. Two service attempts around three model-client attempts can yield six provider calls for one dashboard request. This is the wrong configuration for the service in this lesson:

```yaml
spring:
  ai:
    retry:
      max-attempts: 3 # Wrong when the service already owns the retry.
```

The correct setting here is `max-attempts: 1`, as in `application.yml`. Check gateways and client infrastructure for their own retry policies too. A service-level attempt counter will not reveal extra sends introduced downstream.

### A Local Rate Gate Is Not a Shared Quota

A quota is a provider’s allowance for a particular account, project, model, or other scope. Four application replicas running this example have four independent clocks and four independent pools of permits. They can all admit a request at the same instant. A rollout that adds a replica also adds local capacity, even if the provider allowance does not change.

Requests are only one possible quota unit. If the provider also limits tokens, a short ticket and a ticket containing a long log file can consume different amounts of quota. A token is a piece of text counted by the model. Estimate input size and reserve room for output when token capacity matters; reconcile with usage when the provider returns it. If multiple replicas must honor a shared allowance, enforce it at a shared boundary and decide what happens if that boundary is unavailable. For an optional summary, rejecting new work is safer than treating admission failure as unlimited capacity.

**Key points**
- Finishing a future exceptionally is not the same as stopping its work.
- Retry only failures worth repeating, and never retry sooner than a valid `Retry-After`.
- One local limiter does not enforce a fleet-wide request or token quota.

## Putting It All Together

Ship the policy as a behavior you can test. Use a test HTTP endpoint to return a success, a delay, or a controlled error. For a slow response, check what the transport reports and confirm that it does not silently become a retry outside the service policy. For `503` followed by success, count requests at the endpoint as well as service invocations. For overlap, use a controllable transport or a longer test-only transport timeout. Four starts spaced 350 milliseconds apart span at least 1.05 seconds, so a test that withholds response headers cannot rely on the example’s 650-millisecond timeout to keep the first call active. Verify that all four permits are still held, then check that the fifth request is rejected for concurrency without waiting or sending another HTTP request. Test the rate gate separately with starts close enough together to contend for admission.

Measure user outcomes and work sent to the provider separately. Record summary outcomes such as success, concurrency rejection, rate rejection, budget exhaustion, and terminal failure. Record the number of attempts and their duration, and track local permits in use. Use bounded labels, such as model or outcome, rather than ticket IDs or prompt text. Otherwise, a healthy dashboard response time can hide an AI feature that almost never returns a summary.

```mermaid
flowchart TD
    Load["Traffic and failure tests"] --> Requests["Dashboard outcomes"]
    Load --> Attempts["Provider attempt metrics"]
    Requests --> Compare["Compare outcomes and work"]
    Attempts --> Compare
    Compare --> Change["Change one policy setting"]
    Change --> Load
```
1. **Traffic and failure tests** exercise normal calls, bursts, delays, and provider errors with controlled inputs.
2. The tests record **Dashboard outcomes** so you can see whether agents get summaries, get the original ticket promptly, or see an error.
3. The same tests record **Provider attempt metrics** so you can see how much remote work those outcomes cost.
4. **Compare outcomes and work** to separate capacity problems from retry problems. Fast responses with many rate rejections tell a different story from slow responses with many second attempts.
5. **Change one policy setting** and repeat **Traffic and failure tests**. Adjust the setting that matches the observed failure rather than increasing every limit at once.

Tune for the distribution of real ticket sizes and the time the dashboard can spare. If many summaries finish just after the budget, first try sending less input or requesting less output. If provider refusals rise after adding replicas, review aggregate admission before extending backoff. If retries rarely succeed, remove them or give them a small shared allowance so retry traffic cannot crowd out first attempts. If the feature cannot work within the caller’s deadline, move it off the request path and give the resulting job its own deadline and quota.

Streaming needs a separate policy. The time to the first chunk and the longest acceptable gap between chunks are different waits. Once the application has delivered text to a user, replaying the whole request may duplicate or contradict what was already shown. The example deliberately waits for one complete summary, so it can discard a late result without retracting anything.

**Key points**
- Test what callers see and count what the provider actually receives.
- Tune budgets and limits from measured traffic; do not compensate for overload with more retries.
- Keep optional model work within the caller’s time and capacity constraints.
