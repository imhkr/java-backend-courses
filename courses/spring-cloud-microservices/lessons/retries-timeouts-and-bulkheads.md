# Retries, Timeouts, and Bulkheads

Checkout has 600 milliseconds to ask Inventory whether `SKU-42` is available. On a healthy morning, Inventory answers in 40. During a deployment, one connection closes without a response. Returning an error immediately would send a customer back to their cart even though another Inventory instance might answer.

So Checkout tries again. That fixes the first failure, but during a later incident Inventory is slow rather than unreachable. Each Checkout request waits, tries again, and waits some more. Soon, even requests that never call Inventory are competing for Checkout’s request threads.

The fix is to decide three things separately: which failures deserve another attempt, how long an attempt may wait, and how many Checkout requests may run the Inventory operation at once. Another attempt is a *retry*. A time limit is a *timeout*. A *bulkhead*, named after the partitions that keep a leak from flooding an entire ship, limits how much of the caller’s capacity one dependency can occupy.

After the change, a brief Inventory failure still gets a second chance. A sustained slowdown gets a bounded amount of Checkout’s capacity. Once that capacity is occupied, new Inventory calls fail at the entrance instead of joining a line that Checkout can no longer serve in time.

**Retries, timeouts, and bulkheads are complementary controls that bound how often you repeat remote work, how long you wait for it, and how much local capacity it can occupy.**

## Start With the Caller’s Budget

A *deadline* is the point after which a result is no longer useful to the caller. A *budget* is the amount of time available before that point. Checkout’s 600 ms budget must cover the whole operation: local validation, calling Inventory, and writing the result. The Inventory client does not own all 600 ms just because its HTTP call is the slowest step.

Give Inventory a target of 450 ms and leave the other 150 ms for Checkout. Within that target, allow one retry after a narrowly defined temporary failure. The pause before a retry is *backoff*. A small random change to that pause is *jitter*: it reduces the chance that requests which fail together also retry together. Neither makes another attempt free.

A *concurrency limit* caps the number of operations active at the same instant. In this example, a permit is one of 24 slots on a single Checkout instance. One lookup holds one slot through its first attempt, its backoff, and any retry. This is a *rejecting bulkhead*: when the slots are full, a new lookup fails immediately instead of waiting for a slot.

```mermaid
flowchart TD
    A["Checkout lookup"] --> B{"Inventory slot free?"}
    B -->|No| C["Reject locally"]
    B -->|Yes| D["First HTTP attempt"]
    D -->|Success or failure excluded by policy| H["Return or fail"]
    D -->|Failure matches retry classification| E{"Retry allowed?"}
    E -->|No| H
    E -->|Yes| F["Pause with jitter"]
    F --> G["Second HTTP attempt"]
    G --> H
```
1. **Checkout lookup** asks **Inventory slot free?** before doing any Inventory network work. That protects Checkout even when Inventory cannot answer.
2. If the answer is no, **Reject locally** reports that Checkout has no capacity for this lookup. Inventory sees no request.
3. If the answer is yes, **First HTTP attempt** starts with a slot already held. Success or a failure excluded by the retry policy goes directly to **Return or fail**, which also frees the slot.
4. A failure that matches the retry classification reaches **Retry allowed?** Spring checks the remaining retry count and time budget. If another attempt is not allowed, **Return or fail** propagates the failure and frees the slot.
5. If a retry is allowed, **Pause with jitter** spaces it out while the slot remains held. **Second HTTP attempt** makes the final HTTP call. Whether it succeeds or fails, **Return or fail** frees the slot.

Repeat only work whose effects you understand. An operation is *idempotent* if repeating the same operation does not add further effects. Here Inventory’s `GET` only reads stock; it does not reserve any. Losing the response and repeating the read is acceptable, even though the quantity might change between reads. Losing the response to a stock reservation is different: the reservation may already exist. A timeout tells you what the caller observed, not what Inventory did.

The three limits answer different questions. A timeout does not stop a surge from starting 500 calls at once. A concurrency limit does not stop 24 stalled calls from holding every slot. A retry does not distinguish a short interruption from an outage unless you tell it which failures qualify and when to stop.

**Key points**
- Budget from the caller’s deadline inward, not from the HTTP client outward.
- One retry means at most two attempts at this layer.
- A rejecting bulkhead bounds simultaneous work without adding an admission queue.

## Build the Inventory Boundary

Put the policy at the boundary where Checkout calls Inventory. This example uses Spring’s synchronous `RestClient`, so the calling thread waits for the result. Use `spring-boot-starter-webmvc` for the example endpoint and `spring-boot-starter-restclient` for the HTTP client. Place the classes in `com.example.checkout` under a Spring Boot application that scans that package.

Start with the transport, the part that connects to Inventory and exchanges HTTP messages. A connection timeout limits the time spent establishing a connection when one is needed. A read timeout limits how long the client waits for data during a blocking read. Neither is a stopwatch for the full method: a response that keeps sending data can take longer than one read timeout to finish. The values below are a starting policy for a small JSON response, not a proof that the request cannot run past 450 ms.

```yaml
inventory:
  base-url: http://localhost:8081
```

```java
package com.example.checkout;

import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.resilience.annotation.EnableResilientMethods;
import org.springframework.web.client.RestClient;

@Configuration(proxyBeanMethods = false)
@EnableResilientMethods
public class InventoryClientConfiguration {

    @Bean
    RestClient inventoryRestClient(@Value("${inventory.base-url}") String baseUrl) {
        var requests = new SimpleClientHttpRequestFactory();
        requests.setConnectTimeout(Duration.ofMillis(70));
        requests.setReadTimeout(Duration.ofMillis(100));

        return RestClient.builder()
                .requestFactory(requests)
                .baseUrl(baseUrl)
                .build();
    }
}
```

The client returns a quantity, not a fallback. Zero is a business fact that means “out of stock.” A timeout means “Checkout does not know.” Keeping those outcomes separate stops a network incident from looking like a sudden drop in stock.

```java
package com.example.checkout;

public record StockLevel(String sku, int available) {
}
```

Set the exception boundary explicitly. A transport failure reported by `RestClient` as `ResourceAccessException`, or a 502, 503, or 504 from Inventory, becomes `TemporaryInventoryException`. Those statuses mean a gateway received a bad upstream response, a service was unavailable, or a gateway waited too long, respectively. Checkout elects to retry them once because the operation is a read. A 404, a 401, or a JSON decoding failure stays out of the retry path. Even the transport classification is a starting policy: a permanently wrong hostname can surface as an I/O failure too.

```java
package com.example.checkout;

public final class TemporaryInventoryException extends RuntimeException {

    public TemporaryInventoryException(String message, Throwable cause) {
        super(message, cause);
    }
}
```

```java
package com.example.checkout;

import java.util.Objects;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.resilience.annotation.Retryable;
import org.springframework.stereotype.Service;
import org.springframework.web.client.HttpServerErrorException;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestClient;

@Service
public class RetryingInventoryClient {

    private final RestClient restClient;

    public RetryingInventoryClient(
            @Qualifier("inventoryRestClient") RestClient restClient) {
        this.restClient = restClient;
    }

    @Retryable(
            includes = TemporaryInventoryException.class,
            maxRetries = 1, delay = 25, jitter = 5, timeout = 450)
    public StockLevel fetch(String sku) {
        StockLevel stock;
        try {
            stock = restClient.get()
                    .uri("/stock/{sku}", sku)
                    .retrieve()
                    .body(StockLevel.class);
        } catch (ResourceAccessException failure) {
            throw new TemporaryInventoryException("Inventory I/O failed", failure);
        } catch (HttpServerErrorException failure) {
            switch (failure.getStatusCode().value()) {
                case 502, 503, 504 ->
                        throw new TemporaryInventoryException(
                                "Inventory is temporarily unavailable", failure);
                default -> throw failure;
            }
        }
        return Objects.requireNonNull(stock, "Inventory returned no stock body");
    }
}
```

`maxRetries = 1` counts repetitions, not the first call. The numeric time settings here are in milliseconds. `timeout = 450` sets the retry operation’s total time budget, including the first call and backoff; zero would mean no retry time budget. With just one retry, there is no growing series of delays to configure. With more retries, `multiplier` grows successive delays and `maxDelay` caps them. Those extra attempts still have to fit the caller’s budget.

Use a separate Spring-managed object, or *bean*, for admission. This makes the order explicit: the bulkhead surrounds the entire retry operation. There is no need to infer which annotation runs first on a method carrying both.

```java
package com.example.checkout;

import org.springframework.resilience.annotation.ConcurrencyLimit;
import org.springframework.stereotype.Service;

@Service
public class InventoryLookup {

    private final RetryingInventoryClient inventoryClient;

    public InventoryLookup(RetryingInventoryClient inventoryClient) {
        this.inventoryClient = inventoryClient;
    }

    @ConcurrencyLimit(value = 24, policy = ConcurrencyLimit.ThrottlePolicy.REJECT)
    public StockLevel lookup(String sku) {
        return inventoryClient.fetch(sku);
    }
}
```

Give callers an explicit unavailable response when the bulkhead rejects them or an eligible Inventory failure survives the retry policy. Here both become HTTP 503. In production, record them as separate causes: one means **Checkout did not call Inventory**, while the other means **Checkout tried and did not get a usable answer**. This handler intentionally leaves other failures outside that mapping; decide separately how an Inventory 404 should appear in the public Checkout API.

```java
package com.example.checkout;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.resilience.InvocationRejectedException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class CheckoutStockController {

    private final InventoryLookup inventoryLookup;

    public CheckoutStockController(InventoryLookup inventoryLookup) {
        this.inventoryLookup = inventoryLookup;
    }

    @GetMapping("/checkout/availability/{sku}")
    public StockLevel availability(@PathVariable("sku") String sku) {
        return inventoryLookup.lookup(sku);
    }

    @ExceptionHandler({
            InvocationRejectedException.class,
            TemporaryInventoryException.class
    })
    public ResponseEntity<Void> inventoryUnavailable() {
        return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).build();
    }
}
```

```mermaid
flowchart LR
    A["CheckoutStockController"] --> B["InventoryLookup"]
    B --> C["RetryingInventoryClient"]
    C --> D["Inventory RestClient"]
    D --> E["Inventory HTTP endpoint"]
    C -->|Temporary failure propagates| B
    B -->|Rejection or propagated temporary failure| A
    A -->|Controller exception handler| F["HTTP 503"]
```
1. **CheckoutStockController** sends the requested SKU to **InventoryLookup**, where admission happens.
2. An admitted **InventoryLookup** calls **RetryingInventoryClient** while keeping its slot. The retry policy covers that inner call.
3. **RetryingInventoryClient** calls **Inventory RestClient** for each attempt. The client sends a `GET` to the **Inventory HTTP endpoint** and decodes a successful body as `StockLevel`.
4. If **InventoryLookup** rejects the call, the controller maps the rejection to **HTTP 503** without sending anything to Inventory.
5. If a temporary failure escapes **RetryingInventoryClient**, it propagates through the lookup and the controller also returns **HTTP 503**. The slot is released as the lookup unwinds.

**Key points**
- Put connection and read timeouts on the HTTP transport, where the thread actually waits.
- Retry selected failures, not every exception thrown by the client.
- Separate beans make it clear that one slot covers the original attempt and the retry.
- Unavailable stock data is not the same result as zero stock.

## Under the Hood

`@ConcurrencyLimit` and `@Retryable` are instructions to Spring, not to the JVM. `@EnableResilientMethods` enables the Spring infrastructure that interprets them. As Spring builds the application context, it identifies eligible bean methods and exposes those beans through *proxies*: objects that intercept method calls before forwarding them to the actual bean. The extra behavior around a call is called *advice*. The controller receives a reference to the lookup proxy, and the lookup receives a reference to the retrying client proxy. Starting the app sets up those call paths; it does not fetch stock.

At runtime, a Spring MVC request thread enters `CheckoutStockController.availability`. Its call to `InventoryLookup.lookup` crosses the first proxy. The `ConcurrencyLimitInterceptor` checks the concurrency state shared by calls to that advised operation in this instance. That state accounts for active invocations; it is not a list of stock requests and is not stored in Inventory. If the limit is already reached, `REJECT` throws `InvocationRejectedException` to the caller. The lookup body never runs. Spring’s default `BLOCK` policy would instead make the caller wait for capacity.

When the interceptor admits the invocation, it forwards to the lookup body. That body calls the second injected proxy. The `RetryAnnotationBeanPostProcessor` sets up the advice for the annotated retry method; at invocation time Spring uses the method’s policy to drive attempts with `RetryTemplate`. The policy can be reused; the attempt count, elapsed time, and failure being evaluated belong to this particular invocation. A success on the first call does not schedule a second one.

```mermaid
sequenceDiagram
    participant C as MVC
    participant B as Limit advice
    participant L as Lookup target
    participant R as Retry advice
    participant F as Fetch target
    participant H as RestClient
    participant I as Inventory
    C->>B: Call lookup through proxy
    alt All slots occupied
        B-->>C: Throw InvocationRejectedException
    else Slot available
        B->>B: Claim slot
        B->>L: Invoke lookup
        L->>R: Call fetch through proxy
        R->>F: Invoke fetch, first attempt
        F->>H: Execute GET
        H->>I: GET /stock/SKU-42
        I-->>H: Return 503
        H-->>F: Throw HttpServerErrorException
        F-->>R: Throw TemporaryInventoryException
        R->>R: Check retry policy and back off
        R->>F: Invoke fetch, second attempt
        F->>H: Execute GET
        H->>I: GET /stock/SKU-42
        I-->>H: Return 200 and JSON
        H-->>F: Return decoded stock
        F-->>R: Return stock
        R-->>L: Return stock
        L-->>B: Return stock
        B->>B: Release slot
        B-->>C: Return stock
    end
```
1. **MVC** calls `lookup` through the outer proxy. The same request thread enters **Limit advice**.
2. In **All slots occupied**, **Limit advice** throws `InvocationRejectedException`, which the controller maps to HTTP 503. Neither target method nor the HTTP client runs.
3. In **Slot available**, **Limit advice** claims a slot and invokes the **Lookup target**. That method calls `fetch` through the inner proxy, entering **Retry advice** while the slot is held.
4. **Retry advice** invokes the **Fetch target** for the first attempt. The target calls **RestClient**, which sends `GET /stock/SKU-42` to **Inventory**.
5. **Inventory** returns 503. **RestClient** throws `HttpServerErrorException` to the **Fetch target**, which translates it to `TemporaryInventoryException` before it reaches **Retry advice**.
6. **Retry advice** checks the exception, retry count, and time budget. Here it allows a retry and waits through backoff on the same thread.
7. **Retry advice** invokes the **Fetch target** again. The target calls **RestClient**, which sends another `GET`; **Inventory** returns 200 with JSON.
8. **RestClient** returns decoded stock to the **Fetch target**. The result returns through **Retry advice** and the **Lookup target**. **Limit advice** releases the slot before returning to **MVC**. It also releases the slot if the admitted lookup throws.

On each attempt, `RestClient` expands `/stock/{sku}`, asks `SimpleClientHttpRequestFactory` to create a request for the resolved URI and HTTP method, then executes the request and processes the response. That factory uses JDK HTTP URL connections. A new connection uses the configured connect timeout; a blocking read uses the configured read timeout. On success, `RestClient` uses an HTTP message converter to read the JSON as a `StockLevel`. `retrieve()` creates a response spec. In this example, the terminal `.body(StockLevel.class)` call triggers the exchange, and the default status handler throws for a 4xx or 5xx response before success-body decoding. `fetch` translates only `ResourceAccessException` and HTTP 502, 503, and 504 into `TemporaryInventoryException`. For example, an I/O failure during response-body extraction can be wrapped in a different `RestClientException` and remain outside this retry policy.

There is no dedicated retry worker in this synchronous example. The request thread runs admission, the method body, and the HTTP attempt; it also waits during backoff. Inventory handles the inbound `GET` using its own server execution resources. The next attempt is a fresh invocation of the retrying method body, not a new MVC request and not a new admission check. This is why call order matters: the slot protects both the remote work and the local time spent waiting to repeat it.

The retry time budget covers the whole retry operation, but do not treat it as an interrupt delivered to arbitrary code exactly at 450 ms. The synchronous transport still controls when its blocking I/O returns. Time spent resolving a name, making progress across multiple reads, or consuming a response can make the elapsed time longer than a simple sum of the configured timeouts suggests. If Checkout needs a strict end-to-end deadline, use a client and request path that enforce it, and verify what cancellation actually stops.

### See It Yourself

Set breakpoints in `ConcurrencyLimitInterceptor.invoke`, `RetryingInventoryClient.fetch`, and `SimpleClientHttpRequestFactory.createRequest`. Then make the request below. Configure your test Inventory to return 503 for the first `GET /stock/SKU-42` and 200 with `{"sku":"SKU-42","available":7}` for the second. Use a debugger to inspect call order, not elapsed time: pausing at a breakpoint can consume the retry budget.

```bash
curl -i http://localhost:8080/checkout/availability/SKU-42
```

With breakpoints disabled, count requests at Inventory instead. The 503-then-200 case should reach Inventory twice and return the quantity. A fast 404 should reach it once. To observe rejection, use a test setup that holds 24 admitted invocations open while a 25th reaches Checkout. If necessary, raise the transport timeouts for that test so the first calls remain in flight. Expect the extra call to receive Checkout’s 503 without an additional Inventory request.

**Key points**
- Spring sets up proxies at startup; admission and retry decisions happen on each invocation.
- The limit shares occupancy across calls; retry state belongs to one call.
- Synchronous HTTP and backoff occupy the calling thread and its slot.
- A retry budget is not a substitute for transport deadlines or cancellation.

## Failure Modes Under Load

The easy-to-miss failure is an internal method call. A *self-invocation* is a call from one method to another on the same object. With Spring’s normal proxy-based interception, a call through `this` stays on the target object. It never crosses the proxy, so the inner method’s `@Retryable` is not applied on that path.

```java
package com.example.checkout;

import org.springframework.resilience.annotation.Retryable;

public class WrongInventoryLookup {

    public StockLevel lookup(String sku) {
        return this.fetch(sku); // Bypasses retry advice, even on a Spring bean.
    }

    @Retryable(maxRetries = 1)
    public StockLevel fetch(String sku) {
        throw new TemporaryInventoryException("Simulated Inventory failure", null);
    }
}
```

The fix is the injected bean boundary used in `InventoryLookup`. The small version below shows just the call that matters. It is an illustrative class, not another bean to add to the endpoint. When using class-based proxies, keep the advised methods non-final: a final method is silently not advised, and a final class that needs a class-based proxy makes startup fail.

```java
package com.example.checkout;

public class SeparateBeanInventoryLookup {

    private final RetryingInventoryClient inventoryClient;

    public SeparateBeanInventoryLookup(RetryingInventoryClient inventoryClient) {
        this.inventoryClient = inventoryClient;
    }

    public StockLevel lookup(String sku) {
        return inventoryClient.fetch(sku); // Crosses the injected retry proxy.
    }
}
```

```mermaid
flowchart TD
    A["Caller"] --> B["Retry policy owner"]
    B -->|Initial attempt plus at most one retry| C["Inventory client attempts"]
    A --> D["Caller also retries"]
    D --> E["Gateway also retries"]
    E --> F["Checkout also retries"]
    F --> G["Up to eight Inventory client attempts"]
```
1. **Caller** can send the request through one **Retry policy owner**. That owner is Checkout’s Inventory client in the example.
2. With an **Initial attempt plus at most one retry**, that owner runs at most two **Inventory client attempts** for one caller invocation.
3. In the alternative path, **Caller also retries**, so the caller can make up to two attempts against the gateway.
4. **Gateway also retries**, so each caller attempt can produce up to two attempts against Checkout.
5. **Checkout also retries**, so each invocation that reaches Checkout can produce up to two Inventory client attempts.
6. If each layer makes both attempts and neither a deadline nor admission stops them, the result is **Up to eight Inventory client attempts** for one original request: two times two times two. This counts attempts at the retry layer, not HTTP requests received by Inventory.

Retry multiplication makes a bad failure worse. Pick one owner with enough information to recognize a repeatable operation and classify the failure. Do not automatically retry the 503 from a saturated bulkhead at the next layer: that sends more work toward a caller that has already refused it. Likewise, a 429 means the receiver has asked the caller to slow down; treating it as an immediate retry defeats that signal.

Size the bulkhead for both ends. The sample’s 24 slots are per Checkout instance, not a promise that Inventory can serve 24 calls across the deployment. Ten Checkout replicas can hold up to 240 slots in total. Each slot runs one synchronous client attempt at a time, but work that Inventory continues after Checkout times out can outlive its slot. Autoscaling Checkout can therefore increase pressure on Inventory rather than relieve it. Choose a limit with Inventory’s safe capacity, Checkout’s replica range, and Checkout’s own thread budget in view.

A blocking bulkhead has different costs. `BLOCK` may be reasonable when there is explicitly budgeted wait time and a bounded source of callers, such as a background process with a fixed worker count. For interactive traffic, waiting for admission can tie up request threads before any network attempt starts. That wait happens outside the inner retry budget in this design. Choose `REJECT` when a quick failure is preferable to a late answer. Using virtual threads can reduce the cost of waiting for a Java thread; it does not increase Inventory’s capacity or make queued results useful after the deadline.

Measure the outcomes separately: successful lookups, individual HTTP attempts, successes after retry, transport timeouts, and local rejections. Track active lookups and how long slots stay occupied. Rising attempt counts with flat successful lookup counts are a warning, not proof that retries are ineffective. Separate first attempts from retries and measure how many lookups succeed only after a retry. High rejection with normal Inventory latency can point to a limit that is too low for legitimate bursts; high rejection with rising Inventory latency is a reason to investigate the downstream bottleneck before raising the limit.

**Key points**
- Call advised methods through injected Spring beans, not `this`.
- Assign retries to one layer; retries at several layers multiply calls.
- A per-instance limit grows in aggregate as you add replicas.
- Distinguish local rejection from a downstream failure in operational data.

## What Retries, Timeouts, and Bulkheads Is NOT

```mermaid
flowchart TD
    A["Failed or slow call"] --> B["Check repeat safety"]
    A --> C["Check cancellation"]
    A --> D["Check overload control"]
    B --> E["Retry only repeatable work"]
    C --> F["Separate local wait from remote work"]
    D --> G["Limit active work, not arrival rate"]
```
1. **Failed or slow call** starts three independent checks. A caller’s observation alone does not say whether the operation is safe to repeat, whether the server stopped, or what caused the pressure.
2. **Check repeat safety** leads to **Retry only repeatable work**. A lost response is not evidence that a side effect did not happen.
3. **Check cancellation** leads to **Separate local wait from remote work**. Checkout can stop waiting while Inventory is still executing.
4. **Check overload control** leads to **Limit active work, not arrival rate**. The bulkhead measures occupancy, not requests per second.

### Not a Guarantee Against Duplicate Effects

The wrong retry rule is “if we got no response, send the command again.” Suppose Inventory reserves one unit, then the connection drops before Checkout sees the response. Repeating the command can reserve a second unit. The right rule is to retry only when the operation is repeatable, as the stock read is here, or when the server supports an *idempotency key*: a stable identifier it uses to recognize and handle repeats of one logical command. Sending a key header without server-side enforcement does not make a write safe.

### Not Cancellation of the Remote Operation

A caller-side timeout means Checkout stops waiting or its transport reports that it could not finish an I/O operation in time. It does not prove Inventory stopped running. Inventory may keep a database query active or finish a write after Checkout loses the result. Where useful, propagate a deadline that Inventory understands and enforce it on the work Inventory controls. Treat remote cancellation as a separate capability and test it at the point that owns the work.

### Not a Rate Limiter or a Circuit Breaker

A *rate limiter* caps how many requests may start over time. A concurrency limit caps how many may remain active at once. Twenty-four slots can admit many fast calls per second or fill with 24 slow calls and reject everything else. A *circuit breaker* stops sending calls after observing evidence that a dependency is unhealthy. This bulkhead does not remember whether previous calls failed: once a slot is released, another lookup may enter.

**Key points**
- Retrying a failed response does not make a side-effecting operation safe.
- A local timeout is not proof that Inventory stopped work.
- Concurrency, arrival rate, and dependency health are separate signals.

## Putting It All Together

Start with a contract: Checkout has 600 ms, and its customer needs to know whether stock is available, unavailable, or unknown. A healthy `GET` supplies the stock fact. A brief eligible failure can get one second chance. A full bulkhead or an unresolved temporary failure returns an explicit unavailable response rather than an invented stock count.

Validate the contract with controlled failures before tuning numbers. A small success body tests decoding. A single 503 followed by success tests retry classification and call count. A 404 tests that permanent failures are not repeated. A server that accepts the connection but sends no data tests the transport wait. Enough simultaneous slow requests test whether new arrivals are rejected before they reach Inventory. Use a separate healthy Checkout route during the saturation test to check whether callers outside this dependency can still make progress.

```mermaid
flowchart LR
    A["Set caller budget"] --> B["Bound transport waits"]
    B --> C["Select one retry owner"]
    C --> D["Cap active lookups"]
    D --> E["Test slow and failed calls"]
    E --> F["Tune from measured outcomes"]
```
1. **Set caller budget** reserves time for Checkout’s own work before assigning an Inventory target.
2. **Bound transport waits** places limits at the connection and read operations that actually block the caller. Check how these differ from a full request deadline.
3. **Select one retry owner** gives the Inventory client responsibility for one repeat of a selected failure. Configure the caller and gateway not to retry this operation, and verify separately whether the HTTP transport can resend a request.
4. **Cap active lookups** surrounds the client policy with one local slot per active lookup, including backoff. Full capacity triggers immediate rejection.
5. **Test slow and failed calls** checks not just the returned status but also how many attempts reach Inventory and whether unrelated Checkout work still proceeds.
6. **Tune from measured outcomes** adjusts budgets and capacity using recovered successes, elapsed time, occupancy, and rejections rather than assuming that more retries or slots are better.

Change one control at a time. Longer read timeouts may help valid slow responses, but they hold slots longer. Increasing the limit may reduce local rejections while overloading Inventory. Removing a retry may reduce recovery from brief failures but restore useful throughput during a sustained incident. The policy is working when Checkout still does useful work during a failure, not merely when its Inventory client reports fewer exceptions.

**Key points**
- Verify attempt counts and rejection behavior as well as HTTP responses.
- Keep “unknown” distinct from a valid business answer.
- Tune the policy against the caller’s deadline and the dependency’s capacity.
