# Timeouts, Retries, and Fallbacks

On a normal morning, the Harbor Shop product page asks the Inventory service whether a jacket is in stock. Inventory answers in 40 milliseconds, and the page shows the result next to the size selector.

Then a deployment makes some Inventory requests stall. Product-page requests keep waiting, and the web server has fewer threads available for new requests. A page that already has its product name, price, and photos cannot finish because one optional fact is late.

The first fix lets each page try Inventory three times. That helps when a connection drops once. During the deployment, though, the extra calls reach the same struggling service, and customers wait even longer.

The second fix gives Inventory 600 milliseconds of the page’s time. The page tries again only after selected failures and only if enough time remains. If the page cannot get a trustworthy answer, it says “Availability temporarily unknown.” Checkout still verifies stock before accepting an order.

**A timeout limits how long a caller waits for an operation, a retry makes another attempt after an eligible failure, and a fallback returns an explicitly defined alternative when the caller cannot obtain the normal result.**

## Give the Dependency a Budget

Start with the question the product page needs answered: *Can I show a current stock indication for `JACKET-M` without making the rest of the page wait indefinitely?* The operation is `GET /stock/JACKET-M`. Inventory promises that this read does not reserve stock or change the quantity. That contract matters: if the first response is lost, asking again does not create a second reservation.

An **attempt** is one call through the client code to Inventory. A **connect timeout** limits time spent establishing a new connection; it is not a limit on the whole attempt. A **request timeout** is a transport setting that limits part or all of a request, according to the client implementation. You need to know where its clock stops. A timer that stops at response headers does not tell you when the last byte of JSON will arrive.

A **deadline** is the point after which a result is no longer useful to the caller. A **time budget** is the amount of time available before that point. If the product page has 700 milliseconds to answer, it can allocate up to 600 milliseconds to Inventory and leave the rest for its own work. If earlier work already used some of that allocation, pass the smaller remaining budget rather than starting a new 600-millisecond clock.

For this lesson, start with a 100-millisecond JDK connect timeout, a 200-millisecond Spring read timeout on `JdkClientHttpRequestFactory`, and at most two attempts. Spring’s timer can cancel the pending response or close its still-open body stream; it is not a fresh timeout for each body read. Before starting an attempt, require at least 220 milliseconds to remain. That **attempt allowance** is a policy decision, not another timer, and does not prove an attempt will finish in 220 milliseconds. Between attempts, use **backoff**, a deliberate pause, with **jitter**, a random variation in its length. Here the pause is 30 to 60 milliseconds. These numbers are an example allocation, not a service-level recommendation.

Decide what failure means before wiring the client. For a product page, `UNKNOWN` is honest and useful: it means the page did not verify stock. `OUT_OF_STOCK` means Inventory answered and reported zero units. Checkout has a different contract. A page may display `UNKNOWN`; checkout cannot turn that same answer into permission to sell.

```mermaid
flowchart TD
    Page["Product page"] --> Budget["Inventory budget"]
    Budget --> Lookup["Stock lookup"]
    Lookup -->|Valid reply accepted before the deadline| Known["Verified stock"]
    Lookup -->|Eligible first failure and time for backoff and retry| Retry["One retry"]
    Retry -->|Valid reply accepted before the deadline| Known
    Lookup -->|Handled failure or deadline without a usable result| Unknown["Unknown stock"]
    Retry -->|Handled failure or deadline without a usable result| Unknown
    Known --> Render["Render page"]
    Unknown --> Render
```
1. **Product page** allocates an **Inventory budget** and sets aside time for its other work.
2. **Inventory budget** governs the **Stock lookup**, including whether there is time to start it.
3. A valid reply accepted before the deadline becomes **Verified stock**, whether the quantity is positive or zero.
4. An eligible first failure reaches **One retry** only if the backoff and attempt allowance fit. The worker rechecks the allowance after backoff.
5. If a handled failure or the deadline leaves the caller without a usable result, the outcome is **Unknown stock**.
6. **Render page** uses the resulting indication. It shows verified stock as a fact and unknown stock as an inability to verify.

**Key points**
- Allocate time from the caller’s deadline, not a fresh timeout at every layer.
- Give each timeout a name that says what it actually limits.
- Retry reads whose contract permits repetition, and keep unknown distinct from zero.

## Implement the Policy

Add `spring-boot-starter-restclient` to the product-page application. The example selects the JDK HTTP transport explicitly so the timeout behavior does not change when another HTTP library appears on the classpath. It uses one shared `HttpClient` through Spring’s `JdkClientHttpRequestFactory`. The application configures the service URL separately from the retry rules.

```yaml
inventory:
  base-url: "http://localhost:8081"
```

The transport below retrieves a small JSON document as a `String` before decoding it with Jackson. This is deliberate: the code that waits for the response can include body consumption, not just header receipt. A **response body** is the data sent after the status and headers. This example assumes a small, trusted body; it is not a pattern for buffering large downloads.

```java
package com.example.inventory;

import java.net.http.HttpClient;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

@Configuration(proxyBeanMethods = false)
public class InventoryHttpConfiguration {
    @Bean
    RestClient inventoryRestClient(
            RestClient.Builder builder,
            @Value("${inventory.base-url}") String baseUrl) {
        HttpClient transport = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(100))
                .build();

        var factory = new JdkClientHttpRequestFactory(transport);
        factory.setReadTimeout(Duration.ofMillis(200)); // Not a page deadline.

        return builder.baseUrl(baseUrl)
                .requestFactory(factory)
                .defaultStatusHandler(
                        status -> !status.is2xxSuccessful() && !status.isError(),
                        (request, response) -> {
                            throw new org.springframework.web.client.RestClientResponseException(
                                    "Unexpected Inventory status",
                                    response.getStatusCode(),
                                    response.getStatusText(),
                                    response.getHeaders(),
                                    new byte[0],
                                    null);
                        })
                .build();
    }
}
```

Return a domain value rather than forcing page code to interpret an HTTP exception. An `OptionalInt` makes the distinction explicit: a verified quantity of zero is present; an unknown quantity is absent. The JSON is decoded separately because a body that arrived on time can still violate the Inventory contract.

```java
package com.example.inventory;

import java.util.Objects;
import java.util.OptionalInt;

public record StockView(Status status, OptionalInt available) {
    public enum Status {
        IN_STOCK, OUT_OF_STOCK, UNKNOWN
    }

    public StockView {
        Objects.requireNonNull(status);
        Objects.requireNonNull(available);
        boolean consistent = switch (status) {
            case UNKNOWN -> available.isEmpty();
            case OUT_OF_STOCK -> available.isPresent() && available.getAsInt() == 0;
            case IN_STOCK -> available.isPresent() && available.getAsInt() > 0;
        };
        if (!consistent) {
            throw new IllegalArgumentException("Inconsistent stock result");
        }
    }

    public static StockView verified(int available) {
        return new StockView(
                available > 0 ? Status.IN_STOCK : Status.OUT_OF_STOCK,
                OptionalInt.of(available));
    }

    public static StockView unknown() {
        return new StockView(Status.UNKNOWN, OptionalInt.empty());
    }
}
```

The policy needs two kinds of timekeeping. Use `System.nanoTime()` for elapsed time because it measures intervals independently of wall-clock adjustments. Use a timed `CompletableFuture.get` to limit the caller’s wait for worker readiness, then recheck the deadline before accepting the result. Neither timer guarantees that the caller will be scheduled at the exact deadline. A **future** represents work whose result may arrive later. Here the work runs on a virtual thread, a Java thread designed to make blocking waits cheaper than dedicating a platform thread to each task.

Cheaper waiting is not free capacity. A **bulkhead** limits how many calls can occupy a dependency at once. Here a `Semaphore` provides 32 permits per application instance. A permit belongs to the worker and is released in `finally` when the protected lookup work returns or unwinds, not when the page stops waiting or when the virtual thread terminates. The worker acquires it without queuing. A timed-out lookup that is still doing protected local work continues to occupy its permit.

```java
package com.example.inventory;

import java.net.ConnectException;
import java.net.http.HttpTimeoutException;
import java.time.Duration;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.Semaphore;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientResponseException;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.json.JsonMapper;

@Service
public class InventoryLookup {
    private static final Logger LOG = LoggerFactory.getLogger(InventoryLookup.class);
    private static final long MAX_BUDGET = Duration.ofMillis(600).toNanos();
    private static final long ATTEMPT_ALLOWANCE = Duration.ofMillis(220).toNanos();

    private final RestClient client;
    private final JsonMapper mapper;
    private final Semaphore slots = new Semaphore(32);

    public InventoryLookup(
            @Qualifier("inventoryRestClient") RestClient client,
            JsonMapper mapper) {
        this.client = client;
        this.mapper = mapper.rebuild()
                .disable(tools.jackson.databind.MapperFeature.ALLOW_COERCION_OF_SCALARS)
                .disable(tools.jackson.databind.DeserializationFeature.ACCEPT_FLOAT_AS_INT)
                .build();
    }

    public StockView lookup(String sku, Duration remainingPageBudget) {
        long started = System.nanoTime();
        Duration budget = remainingPageBudget.compareTo(Duration.ofMillis(600)) > 0
                ? Duration.ofMillis(600) : remainingPageBudget;
        if (budget.isNegative() || budget.isZero()) {
            return unavailable("no_budget");
        }
        long deadline = started + Math.min(budget.toNanos(), MAX_BUDGET);
        if (remaining(deadline) < ATTEMPT_ALLOWANCE) {
            return unavailable("no_attempt_budget");
        }

        var ready = new CompletableFuture<Void>();
        var task = new FutureTask<>(() -> {
            if (!slots.tryAcquire()) { // Shed load instead of queueing.
                return unavailable("bulkhead_full");
            }
            try {
                return attempt(sku, deadline);
            } finally {
                slots.release();
            }
        });
        Thread worker = Thread.ofVirtual().unstarted(() -> {
            task.run();
            ready.complete(null);
        });

        worker.start();
        try {
            long wait = remaining(deadline);
            if (wait <= 0) {
                task.cancel(true);
                return unavailable("deadline");
            }
            ready.get(wait, TimeUnit.NANOSECONDS);
            if (remaining(deadline) <= 0) {
                return unavailable("deadline");
            }
            return task.get();
        } catch (TimeoutException exception) {
            task.cancel(true); // Request interruption; the worker owns the permit.
            return unavailable("deadline");
        } catch (InterruptedException exception) {
            task.cancel(true);
            Thread.currentThread().interrupt();
            return unavailable("caller_interrupted");
        } catch (ExecutionException exception) {
            switch (exception.getCause()) {
                case RuntimeException failure -> throw failure;
                case Error failure -> throw failure;
                default -> throw new IllegalStateException(exception.getCause());
            }
        }
    }

    private StockView attempt(String sku, long deadline) {
        for (int number = 1; number <= 2; number++) {
            if (Thread.currentThread().isInterrupted()) {
                return unavailable("worker_interrupted");
            }
            if (remaining(deadline) < ATTEMPT_ALLOWANCE) {
                return unavailable("no_attempt_budget");
            }
            try {
                String body = client.get().uri("/stock/{sku}", sku)
                        .retrieve().body(String.class);
                if (body == null) {
                    return unavailable("empty_body");
                }
                StockReply reply = mapper.readValue(body, StockReply.class);
                if (reply == null || reply.available() == null || reply.available() < 0) {
                    return unavailable("invalid_quantity");
                }
                return StockView.verified(reply.available());
            } catch (RestClientResponseException exception) {
                int status = exception.getStatusCode().value();
                if (number == 2 || (status != 502 && status != 504)) {
                    return unavailable("http_" + status);
                }
            } catch (ResourceAccessException exception) {
                if (number == 2 || Thread.currentThread().isInterrupted()
                        || !retryableIo(exception)) {
                    return unavailable("transport_failure");
                }
            } catch (org.springframework.web.client.RestClientException exception) {
                return unavailable("response_failure");
            } catch (JacksonException exception) {
                return unavailable("invalid_json");
            }

            long pause = TimeUnit.MILLISECONDS.toNanos(
                    ThreadLocalRandom.current().nextLong(30, 61));
            if (remaining(deadline) < pause + ATTEMPT_ALLOWANCE) {
                return unavailable("no_retry_budget");
            }
            LOG.debug("Retrying Inventory after attempt {}", number);
            try {
                TimeUnit.NANOSECONDS.sleep(pause);
            } catch (InterruptedException exception) {
                Thread.currentThread().interrupt();
                return unavailable("worker_interrupted");
            }
        }
        throw new IllegalStateException("Attempt loop exhausted without an outcome");
    }

    private static boolean retryableIo(Throwable failure) {
        for (Throwable cause = failure; cause != null; cause = cause.getCause()) {
            if (cause instanceof HttpTimeoutException || cause instanceof ConnectException) {
                return true;
            }
        }
        return false;
    }

    private static long remaining(long deadline) {
        return deadline - System.nanoTime();
    }

    private static StockView unavailable(String reason) {
        LOG.debug("Inventory unavailable: {}", reason);
        return StockView.unknown();
    }

    public record StockReply(Integer available) {}
}
```

The code retries `502 Bad Gateway` and `504 Gateway Timeout`: an intermediary did not receive a usable or timely answer from its upstream service. It can also retry a first-attempt `ResourceAccessException` with a `ConnectException` or `HttpTimeoutException` in its cause chain, provided the worker is not interrupted and enough time remains. A response-extraction failure does not take that retry branch. It does not retry all server errors or all exceptions. In particular, `429 Too Many Requests` is the service asking for less traffic, not a cue to retry immediately. Missing stock data and malformed JSON are contract failures; repeating the same request is unlikely to repair them.

```mermaid
flowchart TD
    Check["Caller checks remaining time"] -->|Too little| Unknown["Caller returns unknown"]
    Check -->|Enough| Start["Start worker"]
    Start --> Slot["Worker tries a permit"]
    Start --> Wait["Caller waits for readiness with remaining budget"]
    Slot -->|Unavailable| Reject["Worker selects unknown"]
    Reject --> Ready["Signal readiness after task finishes"]
    Slot -->|Acquired| Gate["Check interruption and attempt allowance"]
    Gate -->|Interrupted or too little time| Fallback["Worker selects unknown"]
    Gate -->|Not interrupted and enough time| Call["Call Inventory"]
    Call -->|Valid result| Verified["Worker selects verified stock"]
    Call -->|Handled failure with no retry left or not eligible| Fallback
    Call -->|Eligible first failure| Fit["Check pause and attempt allowance"]
    Fit -->|Fits| Pause["Pause with jitter"]
    Fit -->|Does not fit| Fallback
    Pause -->|Resumes normally| Gate
    Pause -->|Interrupted| Fallback
    Verified --> Release["Release permit in finally"]
    Fallback --> Release
    Call -->|Unexpected exception| Release
    Release --> Ready
    Ready -->|Signal completion| Wait
    Wait -->|Ready and deadline still open| Outcome["Read task result or propagate failure"]
    Wait -->|Deadline reached or caller interrupted| Unknown
```
1. The caller starts a worker only if the initial remaining budget meets the attempt allowance.
2. The worker tries to acquire a permit without queuing. If none is available, it finishes with unknown without calling Inventory.
3. After acquiring a permit, the worker checks interruption and remaining time before making an HTTP call.
4. Only an eligible first failure can reach the backoff check. If the pause and attempt allowance fit, the worker sleeps and checks admission again before issuing a retry.
5. The worker releases its permit in `finally` before signaling readiness, including when the protected work throws unexpectedly.
6. The caller can return unknown independently of the worker. It requests cancellation if its timed wait expires or is interrupted, and it checks the deadline again before reading a completed task’s outcome.

**Key points**
- Choose the HTTP transport explicitly when the policy depends on its behavior.
- Give retries both an attempt limit and a remaining-time check.
- Release a concurrency permit when the work ends, not merely when the caller leaves.
- Separate transport failures from invalid domain data.

## Under the Hood

At startup, Spring calls `inventoryRestClient` to build the configured `RestClient`. The bean stores client configuration, including the request factory and the base URL. The `InventoryLookup` bean receives that client and Boot’s Jackson `JsonMapper` through its constructor. Building these objects does not test the remote URL or establish an Inventory connection. There is no retry proxy in this implementation: the loop is application code.

When the product-page thread calls `lookup`, it calculates a deadline and starts a virtual thread. The page thread waits for completion with the remaining budget; the virtual thread attempts to acquire the permit and runs the HTTP call. The `Semaphore` tracks available permits. It deliberately does not give arriving pages an application-level queue to wait in.

```mermaid
sequenceDiagram
    participant P as Page
    participant W as Worker
    participant R as RestClient
    participant F as Request factory
    participant A as JDK request adapter
    participant J as JDK client
    participant I as Inventory
    P-)W: Start worker with the existing deadline
    Note over P: Wait for readiness using the remaining budget
    W->>W: Acquire permit and check attempt admission
    W->>R: body(String.class)
    R->>F: Create ClientHttpRequest
    F-->>R: Return JDK-backed request adapter
    R->>A: Execute request
    A->>J: Submit JDK request with an input-stream body handler
    J->>I: Send request over a new or reused connection
    I-->>J: Send status and headers
    J-->>A: Supply response with a body stream
    A-->>R: Return ClientHttpResponse
    Note over R,I: Status handling or string conversion can wait for body bytes
    I-->>J: Send remaining body bytes
    R-->>W: Return text or throw
    W->>W: Decode or classify, finish protected work
    W->>W: Release permit in finally and finish task.run()
    W-->>P: Signal ready
    Note over P: Recheck the deadline before reading the task outcome
```
1. **Page** starts **Worker** with the deadline already set. Waiting for the worker to be scheduled spends part of that budget.
2. The diagram shows one admitted, terminal attempt whose body is still arriving when the response stream becomes available. A rejected lookup does not call **RestClient**.
3. The terminal `body(String.class)` call executes the exchange. **RestClient** gets a `ClientHttpRequest` from the factory and executes it; the request adapter submits the JDK request.
4. **JDK client** sends the request over a reused or new connection. The connect timeout applies to a new connection, not a reused one.
5. The adapter can return a `ClientHttpResponse` after the headers arrive, without waiting for the whole body. **RestClient** applies status handling before normal conversion; either operation can read the stream.
6. **Worker** decodes the text or classifies the failure. If it retries, it repeats the HTTP portion only after backoff and another admission check.
7. **Worker** releases the permit when protected work ends and signals readiness after `task.run()` returns. If the caller’s timed wait throws `TimeoutException`, **Page** requests cancellation and returns unknown without waiting for that signal. If readiness arrives, **Page** checks the deadline again before reading the task outcome.

`RestClient` creates the request specification when you call `get()` and fills in the URI when you call `uri(...)`. `retrieve()` gives you a response specification. `body(String.class)` is where that construction turns into network I/O. `JdkClientHttpRequestFactory` creates the request exposed through Spring’s `ClientHttpRequest` interface. The transport uses `java.net.http.HttpClient` to execute a JDK `HttpRequest`.

Spring receives a `ClientHttpResponse` and applies status handling before normal success-body conversion. With the default handlers, an error status produces a `RestClientResponseException` subtype. Status handling may read the error body for the exception, so an error response that sends headers promptly and then dribbles bytes can cost more time than its status suggests. For a successful string response, `StringHttpMessageConverter` reads the body; only after that does the worker call `JsonMapper.readValue`. Transport time and JSON parsing time are separate, but both count against the page’s outer wait.

The transport can use internal threads to make progress on network I/O. That does not make the application call nonblocking: the worker still waits for the `RestClient` result, and the page still waits for the worker. A **platform thread** is backed by an operating-system thread; the page can occupy one during this wait if the web server uses platform threads for requests. Virtual threads change the cost of waiting, not the amount of downstream capacity.

If the timed wait expires, `FutureTask.cancel(true)` asks Java to interrupt the worker if it is running. An **interrupt** is a cooperative cancellation signal, not a command that stops execution everywhere. It can wake the worker from retry sleep. It does not prove that an HTTP exchange has stopped, or that Inventory stopped handling a request it already received. That is why stopping the page’s wait and releasing the worker’s permit are different events.

### See It Yourself

Add the logger to `application.yml` in a development profile or your local configuration. The messages identify policy decisions without logging the SKU or response body.

```yaml
logging:
  level:
    com.example.inventory.InventoryLookup: DEBUG
```

Set breakpoints at `JdkClientHttpRequestFactory.createRequest`, `StringHttpMessageConverter.readInternal`, and the `TimeoutException` handler in `InventoryLookup`. First return `{"available":7}` from `GET /stock/JACKET-M`. Walk from request creation into body conversion and see Jackson run after the text arrives. To isolate the caller’s deadline, set the factory read timeout longer than the lookup budget, then hold back the last bytes of the body past that budget. Compare where the worker is waiting with where the page selects unknown. Use logs rather than suspending all threads when measuring time: a debugger pause changes the experiment.

**Key points**
- Startup constructs the client; a terminal response operation sends the request at runtime.
- A status code can arrive before the body is consumed and decoded.
- The caller’s timed wait and the transport’s cancellation are separate events.
- Inspect thread state as well as logs when diagnosing where time went.

## Keep Failures From Spreading

A retry uses capacity during the period when capacity may already be scarce. If 100 page lookups reach this policy and all first attempts fail in an eligible way, up to 100 additional attempts can follow. If a gateway independently retries every application attempt once, a single page lookup can cause up to four gateway-to-Inventory attempts. That is **retry amplification**: independently reasonable policies multiply across layers. Jitter spreads attempts over time without changing the attempt cap. With this deadline-aware policy, a longer sampled pause can also cause a retry to be skipped.

Choose one layer to own retries for this call path. The application is a good owner here because it knows that the page can render with unknown stock and that checkout cannot. Audit gateway and transport behavior too: an application attempt is not necessarily one request seen on the wire. The application controls how many times its loop calls `RestClient`, not every lower-level reconnect, intermediary retry, or request retransmission.

The example holds a permit through backoff. That trades some utilization for isolation: a worker in its retry pause cannot be replaced by another worker that starts immediately and also schedules a retry. A limit of 32 per instance is not a fleet limit. Ten page instances can occupy up to 320 such permits, and a timed-out downstream operation may outlive the worker that initiated it. Size local limits against the downstream capacity you own; do not infer downstream concurrency solely from the local semaphore.

One tempting fix is to treat every server error alike and keep trying. The following code instead assigns a narrow retry classification. This decision belongs alongside the dependency contract; it is not a general list of safe statuses for every API.

```java
package com.example.inventory;

public final class InventoryStatusPolicy {
    private InventoryStatusPolicy() {}

    public static boolean retryableWrong(int status) {
        return status >= 500; // Repeats even an unsupported operation.
    }

    public static boolean retryableForProductPage(int status) {
        return status == 502 || status == 504; // Still needs time and capacity.
    }
}
```

Do not send every failure at error log level during an outage. An application receiving hundreds of failures per second can spend real time formatting, buffering, and shipping those messages. Count outcomes instead: first-attempt success, retry success, deadline exhaustion, capacity rejection, and upstream status or contract failure. Record the total lookup duration alongside individual attempt duration so a fast second request does not hide the slow path the customer experienced. Use bounded labels such as `deadline` or `bulkhead_full`, not individual SKUs, URLs with identifiers, or exception messages.

```mermaid
flowchart TD
    Slow["Inventory slows"] --> Held["Admitted work holds permits longer"]
    Held -->|All permits held at tryAcquire| Shed["New lookup returns unknown"]
    Held -->|Protected work returns or unwinds| Release["Worker releases permit in finally"]
    Wait["Caller waits with remaining budget"] -->|Timed wait expires| Stop["Caller requests interruption and returns unknown"]
```
1. When **Inventory slows**, admitted work can hold permits longer. If every permit is held when a new worker calls `tryAcquire()`, it returns unknown without contacting Inventory or queuing.
2. Each caller waits using the deadline established before starting its worker. If the timed wait expires, the caller requests interruption and returns unknown; it does not release a permit.
3. The worker releases its permit in `finally` when the protected work returns or unwinds, regardless of whether the caller is still waiting.

**Key points**
- Own retries at one layer and account for additional attempts elsewhere.
- Use a concurrency limit to reject excess work rather than queue it past usefulness.
- Measure outcomes and total caller wait, not just successful HTTP attempts.

## What Timeouts, Retries, and Fallbacks Is NOT

### A Connect Timeout Is Not a Whole-Call Deadline

A connection can succeed in 10 milliseconds and then carry a response that never finishes. The success of the connect phase says nothing about how quickly Inventory will produce headers or how quickly the caller will consume the body. Even a request timeout alone does not cover everything that happens before or after the transport exchange: worker scheduling, backoff, and decoding still take time. Keep the outer deadline, and use transport timeouts to help the underlying work finish rather than merely abandoning the result.

### A Retry Is Not Permission to Repeat a Write

An **idempotent operation** has the same intended effect when repeated as it does when performed once. A reservation `POST` does not become idempotent because the client got a timeout: Inventory might have committed the reservation and lost the reply. If a write must support retry, an **idempotency key** is a stable identifier for the logical operation, and the server must recognize repeated submissions of that key without applying the effect again. The header alone does not provide that guarantee. Until the server owns that contract, do not put a reservation inside this lookup retry loop.

### A Fallback Is Not a Fabricated Success

A fallback has to preserve the truth the caller needs. Showing zero on an outage turns missing evidence into a stock claim. Substituting yesterday’s stock count without its timestamp would create a different problem: it looks as trustworthy as a fresh read. If a page can use an older value, expose its age and apply a maximum age agreed with the product owner. This lesson uses unknown instead, so the page needs no separate source of stock data during an incident.

```java
package com.example.inventory;

public final class StockLabel {
    private StockLabel() {}

    public static String wrong(StockView stock) {
        return stock.available().orElse(0) + " in stock"; // Unknown becomes zero.
    }

    public static String forProductPage(StockView stock) {
        return switch (stock.status()) {
            case IN_STOCK -> stock.available().orElseThrow() + " in stock";
            case OUT_OF_STOCK -> "Out of stock";
            case UNKNOWN -> "Availability temporarily unknown";
        };
    }
}
```

```mermaid
flowchart LR
    Result["Stock result"] -->|Positive quantity| In["Show quantity"]
    Result -->|Verified zero| Out["Show out of stock"]
    Result -->|No verified quantity| Unknown["Show unknown"]
```
1. **Stock result** carries the verified quantity or explicitly records that none is available.
2. For a positive verified quantity, **Show quantity** displays the actual count.
3. For verified zero, **Show out of stock** reports what Inventory answered.
4. For no verified quantity, **Show unknown** tells the customer that the page could not check stock, without asserting a count.

**Key points**
- A fast connection does not imply a fast response.
- A lost reply is not evidence that a write did not happen.
- A fallback must be truthful about what was and was not verified.

## Putting It All Together

Read the lookup as one decision, not as three independent settings. At 0 milliseconds, the page gives the lookup 600 milliseconds. Suppose `RestClient` finishes handling the gateway’s `502` and throws the response exception at 180 milliseconds. With a sampled 40-millisecond pause, the next attempt can start at about 220 milliseconds if scheduling permits. It has roughly 380 milliseconds left, more than the 220-millisecond allowance. If the lookup verifies `{"available":3}` and the caller accepts it before the deadline, the page displays “3 in stock.”

With only 300 milliseconds to start, the same failure leaves 120 milliseconds. The retry needs the sampled pause plus the 220-millisecond allowance, so the lookup returns unknown without making another request or deliberately waiting out the remaining time.

```mermaid
sequenceDiagram
    participant P as Page
    participant L as Lookup
    participant G as Gateway
    participant I as Inventory
    P->>L: Allow 600 ms
    L->>G: Request stock for JACKET-M
    G-->>L: Return 502 response
    Note over L: Response exception reaches the policy at 180 ms
    L->>L: Check budget, pause 40 ms, and recheck
    L->>G: Retry stock request
    G->>I: Forward stock request
    I-->>G: Report 3 available
    G-->>L: Forward successful response
    L-->>P: Return verified result before deadline
    P->>P: Render 3 in stock
```
1. **Page** gives **Lookup** up to 600 milliseconds.
2. **Lookup** requests stock for `JACKET-M` through **Gateway** without making a reservation.
3. **Gateway** returns `502`. By 180 milliseconds, status handling has raised the response exception; the retry decision uses the budget remaining at that point.
4. **Lookup** checks that the 40-millisecond pause and attempt allowance fit, sleeps, then rechecks admission before retrying through **Gateway**.
5. **Inventory** reports three units. **Lookup** verifies the response and returns it before the deadline.
6. **Page** renders “3 in stock.” That is a stock indication, not a promise that checkout will succeed.

Before shipping, exercise four cases against a controllable HTTP test endpoint: a valid zero; a `502` followed by a valid body; a `429`; and a response that sends headers but stalls during the body. Check the result and count requests received at the endpoint. Test the body stall with an elapsed-time range and scheduling margin rather than a millisecond-exact assertion. Separately, hold enough calls open to exhaust the permits and verify that the next lookup returns unknown without reaching the endpoint.

Spring Framework also offers `org.springframework.resilience.annotation.Retryable` with `@EnableResilientMethods`. An annotation is useful when a repeatable policy applies at a Spring-managed method boundary. Use an explicit policy when the operation needs to decide from a changing caller budget, coordinate a permit, and return a typed fallback. In either design, write down which layer owns retries and which failures mean the caller must stop. Those choices matter more than whether the loop lives in your code.

**Key points**
- Walk both the successful retry and the no-time-to-retry path before shipping.
- Verify the result, request count, and caller wait under deliberate failure.
- Keep the product page useful without weakening checkout’s stock guarantee.
