# Circuit Breakers with Resilience4j

Checkout asks a carrier for a shipping quote before it lets a customer place an order. On a normal day, the carrier returns a price and checkout moves on. During an incident, the carrier accepts connections but takes too long to reply. Each checkout request waits, even though the last several requests have already failed.

You add a read timeout: the HTTP client stops waiting when a socket read takes too long. That helps each request leave sooner, but it does nothing to stop the *next* request from trying the same carrier. Under load, checkout keeps tying up request threads and connections on work that rarely succeeds.

What you want is a decision before the network call: have enough recent attempts gone badly that checkout should stop sending more for a while? When the carrier is unhealthy, checkout can return `503 Service Unavailable` promptly. It should not tell the customer that shipping is free or that their address is unsupported.

After a short pause, checkout lets a few real requests try the carrier again. If those requests are fast enough and succeed often enough, normal traffic resumes. If not, checkout goes back to rejecting calls without contacting the carrier.

**A circuit breaker is a stateful guard that stops admitting calls to a dependency when recent outcomes cross a threshold and admits a limited number of trial calls to decide when to resume.**

## Stop Calling a Failing Dependency

A breaker answers one question: **may this attempt start?** It answers using outcomes it has already observed, not knowledge of what the carrier is doing right now. A carrier may recover while checkout is still rejecting calls, or fail while checkout is still admitting them. Those delays are the price of making a decision from evidence rather than from a single result.

Resilience4j calls its normal state **closed**: the circuit is complete and calls can pass. **Open** means new calls are rejected. **Half-open** means a limited number of calls may pass so the breaker can collect new evidence. These trial calls are called *probes*. In this lesson they are ordinary checkout requests, not a separate health-check job.

```mermaid
stateDiagram-v2
    state "Half-open" as HalfOpen
    [*] --> Closed
    Closed --> Open: Threshold reached
    Open --> HalfOpen: Wait elapsed and a call arrives
    HalfOpen --> Closed: Four outcomes recorded and both rates below threshold
    HalfOpen --> Open: Four outcomes recorded and either rate at or above threshold
```
1. The breaker starts in `Closed`, where it admits calls and records their outcomes.
2. `Closed` moves to `Open` when enough calls have been recorded and either configured rate reaches its threshold.
3. `Open` can move to `Half-open` when the wait has elapsed and a new call asks for permission. The elapsed wait alone does not send a probe in this setup.
4. In this configuration, `Half-open` evaluates its sample once it has four recorded outcomes. If both rates are below their thresholds, the breaker closes and starts a fresh closed-state sample.
5. If either rate is at or above its threshold, the breaker reopens. New calls are again rejected for the configured wait.

A **sliding window** is the sample of recent outcomes the breaker uses to calculate rates. This lesson uses a count-based window that holds up to 20 completed calls. Once it fills, each newly recorded outcome replaces the oldest one. The window describes how much history the breaker remembers, not how many calls may run at once.

The breaker starts evaluating after 10 recorded calls. At that point, five failures out of ten reach a 50% failure threshold. One failure out of one does not open the breaker: the minimum sample has not been met. Increasing the minimum makes the decision less sensitive to a few bad calls, but makes checkout absorb more failures before it reacts.

A **slow call** is one whose measured duration exceeds the configured slow-call duration. Here, a quote that takes longer than 350 milliseconds counts as slow even if it succeeds. A slow failure contributes to both rates; the breaker compares the failure and slow-call rates separately. This matters when the carrier still answers correctly but is already consuming more of checkout's time than checkout can afford.

Use a breaker when the dependency can fail repeatedly and an early rejection is useful to the caller. It does not make sense around local postal-code validation: bad input needs a validation response, not a history-based decision that might turn away the next customer.

**Key points**
- Closed admits, open rejects, and half-open admits a limited probe sample.
- The minimum sample controls when evaluation starts; the window controls how much history is retained.
- Successful calls can open a breaker if enough of them are slow.

## Guard the Shipping Quote Call

The sample is a Spring Boot checkout application. Its carrier contract is small: `GET /quotes/{postalCode}` returns `200` with a quote or `404` when the carrier does not serve that postal code. A valid quote looks like this:

```json
{"currency":"USD","amountInCents":799}
```

Use the Spring Cloud Resilience4j starter for integration and inject Resilience4j's `CircuitBreakerRegistry`, the object that holds named breaker instances. The application calls the native synchronous `CircuitBreaker` API so the example has one explicit guard and no breaker-managed worker thread. The Spring Cloud `CircuitBreakerFactory` is another entry point when you want its common adapter API. If you switch to it, check which timeout and execution policies the adapter adds instead of assuming the native call trace still applies.

```mermaid
flowchart LR
    Y["Application YAML"] --> R["Breaker registry"]
    R --> G["Quote gateway"]
    B["Boot REST builder"] --> C["Carrier client"]
    Y --> C
    C --> G
    G --> K["Checkout controller"]
```
1. `Application YAML` defines the policy for `shippingQuote`; the Spring integration initializes that named breaker in the `Breaker registry`.
2. The `Breaker registry` supplies the shared breaker to the `Quote gateway` during construction.
3. The `Boot REST builder` lets the `Carrier client` build a `RestClient` once rather than construct one per request.
4. `Application YAML` also supplies the carrier address and the connect and read timeouts used by the `Carrier client`.
5. The `Carrier client` supplies the actual HTTP operation that the `Quote gateway` guards.
6. The `Quote gateway` supplies the guarded operation to the `Checkout controller`, which decides what HTTP response to send to its own caller.

### Dependencies and configuration

Use this Maven build with Java 25. The Spring Cloud bill of materials, or BOM, supplies managed dependency versions. Actuator exposes local operational endpoints; the Resilience4j Micrometer dependency supplies breaker measurements for those endpoints.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>checkout-shipping</artifactId>
    <version>1.0.0</version>

    <properties>
        <java.version>25</java.version>
    </properties>

    <dependencyManagement>
        <dependencies>
            <dependency>
                <groupId>org.springframework.cloud</groupId>
                <artifactId>spring-cloud-dependencies</artifactId>
                <version>2026.0.0</version>
                <type>pom</type>
                <scope>import</scope>
            </dependency>
        </dependencies>
    </dependencyManagement>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-restclient</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.cloud</groupId>
            <artifactId>spring-cloud-starter-circuitbreaker-resilience4j</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-actuator</artifactId>
        </dependency>
        <dependency>
            <groupId>io.github.resilience4j</groupId>
            <artifactId>resilience4j-micrometer</artifactId>
        </dependency>
        <dependency>
            <groupId>org.junit.jupiter</groupId>
            <artifactId>junit-jupiter</artifactId>
            <scope>test</scope>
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

Put the following in `src/main/resources/application.yml`. The timings are teaching values, not general recommendations. The loopback binding keeps the example's operational endpoints on your machine.

```yaml
server:
  address: 127.0.0.1
  port: 8080

shipping:
  base-url: http://127.0.0.1:8091
  connect-timeout-ms: 200
  read-timeout-ms: 500

resilience4j:
  circuitbreaker:
    instances:
      shippingQuote:
        slidingWindowType: COUNT_BASED
        slidingWindowSize: 20
        minimumNumberOfCalls: 10
        failureRateThreshold: 50
        slowCallRateThreshold: 50
        slowCallDurationThreshold: 350ms
        waitDurationInOpenState: 10s
        permittedNumberOfCallsInHalfOpenState: 4
        automaticTransitionFromOpenToHalfOpenEnabled: false

management:
  endpoints:
    web:
      exposure:
        include: "health,metrics"
```

### The HTTP attempt and its guard

Put the production types in `src/main/java/com/example/shipping`, one file per public type. The application class starts component scanning in that package.

```java
package com.example.shipping;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ShippingApplication {
    public static void main(String[] args) {
        SpringApplication.run(ShippingApplication.class, args);
    }
}
```

```java
package com.example.shipping;

public record ShippingQuote(String currency, long amountInCents) {}
```

```java
package com.example.shipping;

public final class ShippingProviderUnavailable extends RuntimeException {
    public ShippingProviderUnavailable(String message) {
        super(message);
    }

    public ShippingProviderUnavailable(String message, Throwable cause) {
        super(message, cause);
    }
}
```

The carrier client translates protocol outcomes into Java outcomes. `Optional.empty()` means the carrier answered the question and said it has no coverage. An exception means the client did not obtain a usable answer. That distinction is important because a normal return counts as a success in this breaker's outcome policy.

```java
package com.example.shipping;

import java.util.Optional;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;

@Component
public final class CarrierQuoteClient {
    private final RestClient restClient;

    public CarrierQuoteClient(
            RestClient.Builder builder,
            @Value("${shipping.base-url}") String baseUrl,
            @Value("${shipping.connect-timeout-ms}") int connectTimeoutMs,
            @Value("${shipping.read-timeout-ms}") int readTimeoutMs) {
        var requests = new SimpleClientHttpRequestFactory();
        requests.setConnectTimeout(connectTimeoutMs);
        requests.setReadTimeout(readTimeoutMs);
        this.restClient = builder.baseUrl(baseUrl).requestFactory(requests).build();
    }

    public Optional<ShippingQuote> quote(String postalCode) {
        try {
            ShippingQuote quote = restClient.get()
                    .uri("/quotes/{postalCode}", postalCode)
                    .retrieve()
                    .body(ShippingQuote.class);
            if (quote == null) {
                throw new ShippingProviderUnavailable("Carrier returned no quote body");
            }
            return Optional.of(quote);
        } catch (HttpClientErrorException.NotFound noCoverage) {
            return Optional.empty(); // The carrier contract defines this as a valid answer.
        } catch (RestClientException failure) {
            throw new ShippingProviderUnavailable("Carrier quote request failed", failure);
        }
    }
}
```

The gateway gets the existing `shippingQuote` instance. `find` makes a misspelled or missing name a startup error instead of letting the application create a breaker with defaults under the wrong name. Pass the HTTP attempt as a `Supplier`, a function that takes no arguments and supplies a value when called. The lambda defers the network call until the breaker gives permission.

```java
package com.example.shipping;

import java.util.Optional;

import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import io.github.resilience4j.circuitbreaker.CircuitBreakerRegistry;
import org.springframework.stereotype.Service;

@Service
public final class ShippingQuoteGateway {
    private final CircuitBreaker breaker;
    private final CarrierQuoteClient carrier;

    public ShippingQuoteGateway(CircuitBreakerRegistry registry, CarrierQuoteClient carrier) {
        this.breaker = registry.find("shippingQuote")
                .orElseThrow(() -> new IllegalStateException("Missing shippingQuote breaker"));
        this.carrier = carrier;
    }

    public Optional<ShippingQuote> quote(String postalCode) {
        return breaker.executeSupplier(() -> carrier.quote(postalCode)); // Guard the HTTP attempt.
    }
}
```

The controller validates the input before calling the gateway. It translates an attempted carrier failure and a breaker rejection to the same public `503`. The customer cannot get a quote in either case, but the operations team needs to distinguish the two outcomes.

```java
package com.example.shipping;

import io.github.resilience4j.circuitbreaker.CallNotPermittedException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/checkout/shipping-quotes")
public final class CheckoutShippingController {
    private final ShippingQuoteGateway quotes;

    public CheckoutShippingController(ShippingQuoteGateway quotes) {
        this.quotes = quotes;
    }

    @GetMapping("/{postalCode}")
    public ResponseEntity<ShippingQuote> quote(@PathVariable("postalCode") String postalCode) {
        if (!postalCode.matches("[0-9]{5}")) {
            return ResponseEntity.badRequest().build();
        }

        try {
            return ResponseEntity.of(quotes.quote(postalCode));
        } catch (ShippingProviderUnavailable | CallNotPermittedException unavailable) {
            // Translate after the breaker has seen the original outcome.
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).build();
        }
    }
}
```

This carrier contract deliberately treats every other HTTP error as abnormal. If the carrier also returns a generic `404` for routing mistakes, status alone cannot distinguish an incorrect URL from a real coverage miss. Agree on a distinct error code in the response body before treating that status as a valid business answer.

**Key points**
- Resolve the configured breaker once and share it across requests to the same operation.
- Pass a deferred call to `executeSupplier`; do not perform the HTTP call first.
- Keep invalid input, a valid negative answer, and an unavailable dependency distinct.

## Under the Hood

Startup builds the registry, the named breaker, and the application objects that use it. The registry provides one breaker per name within that registry. For `shippingQuote`, the state starts closed and the sample is empty. Neither creating the breaker nor building the `RestClient` sends a request to the carrier. The first HTTP attempt happens only when request handling reaches the supplier and the breaker admits it.

```mermaid
sequenceDiagram
    participant Ctrl as Controller
    participant Gate as Gateway
    participant CB as Breaker
    participant Cli as Client
    participant Up as Carrier
    Ctrl->>Gate: quote
    Gate->>CB: executeSupplier
    CB->>CB: acquirePermission
    alt Permission granted
        CB->>Cli: Run supplier
        alt GET is sent
            Cli->>Up: GET /quotes/{postalCode}
            alt HTTP response arrives
                Up-->>Cli: HTTP response
            else No HTTP response arrives
                Note over Cli: The attempt can fail locally, for example on read timeout
            end
        else Connection fails before sending GET
            Note over Cli: The attempt fails without sending an HTTP request
        end
        Cli-->>CB: Return a result or throw an Exception
        CB->>CB: Report duration and result or exception
        CB-->>Gate: Result or exception
    else Permission denied
        CB-->>Gate: CallNotPermittedException
    end
    Gate-->>Ctrl: Result or exception
```
1. `Controller` calls `Gateway` after validating the postal code. Rejected input never enters the breaker.
2. `Gateway` passes the lambda to `Breaker` through `executeSupplier`. The lambda describes work that has not started.
3. `Breaker` calls `acquirePermission` to evaluate the current state before starting the attempt.
4. If permission is granted, `Breaker` runs the supplier, which calls `Client` on the same thread.
5. `Client` attempts `GET /quotes/{postalCode}`. Connection setup can fail before the request is sent. If the request is sent, the client can receive a response or fail without receiving one.
6. `Client` returns a quote or an empty result, or throws. `Breaker` records the duration and outcome, then returns the result or propagates the exception to `Gateway`.
7. If permission is denied, `Breaker` throws `CallNotPermittedException` to `Gateway` without invoking `Client`. There is no outbound HTTP attempt to time or classify.
8. `Gateway` passes the result or exception to `Controller`. `Controller` maps a quote to `200`, no coverage to `404`, and unavailability to `503`.

### From permission to measurement

`CircuitBreaker` is the Resilience4j interface. The registry's breaker is implemented by `CircuitBreakerStateMachine`. The native `executeSupplier` method uses `CircuitBreaker.decorateSupplier` and invokes the decorated supplier immediately. That decoration adds a permission check and outcome reporting around the original supplier. It does not hand the work to a different thread.

`CircuitBreakerStateMachine` keeps its current state in an atomic reference, which lets threads see state changes safely. In the closed state, permission does not depend on how many other requests are in flight. In the open state, a permission request before the wait expires is rejected. Once the wait expires, an arriving caller can trigger the transition to half-open and compete for a probe permit. If all probe permits have been taken, an additional caller is rejected rather than queued for a probe result.

After permission is granted, the decoration measures elapsed time around the supplier. A normal return goes through `onResult`; an exception from the attempt goes through `onError` and is rethrown. The measured interval includes the carrier client's connection and response work, including decoding the quote. It does not include the time checkout spent validating the postal code or writing its response. A rejected call never enters that measured interval.

### From measurement to a state change

The count-based window keeps a fixed number of outcome slots and running totals. On a completed attempt, the breaker adds the new outcome. If the window was full, it also subtracts the outcome it evicts. This is why evaluating the rates does not require scanning 20 calls every time. The bookkeeping is thread-safe, but it does not hold a lock around the HTTP operation. Many calls can be waiting for the carrier while the sample is still too small to open the breaker.

Once the sample is large enough, the breaker compares the rates to their thresholds. The attempted call that crosses a threshold still returns its own outcome. It is not retroactively rejected. Likewise, opening the breaker does not recall network requests other threads already started. Under load, the service can continue to receive carrier replies and timeouts after the breaker has opened.

Half-open starts a fresh sample rather than reusing the old 20-call window. In this configuration, the breaker evaluates after four outcomes are recorded in half-open: two failures or two slow calls reopen it; if both rates are below 50%, it closes with a fresh window. Normally those four outcomes come from probes. The state machine reports each completion to the state current at reporting time, though, so a call admitted while closed can finish late and count toward the half-open sample. Previously recorded outcomes are not copied into it.

### See It Yourself

Start checkout with nothing listening on port `8091`. Then send eleven requests close together. Connection failures should fill the minimum sample; the next request during the open wait should be rejected without a connection attempt. Both paths return `503`, so status codes alone cannot prove that the breaker worked.

```bash
mvn spring-boot:run
```

```bash
for attempt in {1..11}; do
  curl -sS -o /dev/null -w '%{http_code}\n' \
    http://127.0.0.1:8080/checkout/shipping-quotes/02139
done

curl -fsS \
  'http://127.0.0.1:8080/actuator/metrics/resilience4j.circuitbreaker.not.permitted.calls?tag=name:shippingQuote'
```

To watch the split directly, set breakpoints in `CircuitBreakerStateMachine.acquirePermission` and `CarrierQuoteClient.quote`. An admitted call hits both. A call rejected during the open wait hits the permission check but never reaches `CarrierQuoteClient.quote`. If you pause long enough between requests, the next request may instead be admitted as a half-open probe.

**Key points**
- Permission is checked before network I/O. The native decorator reports normal returns through `onResult` and caught `Exception`s through `onError`; an `Error` propagates without being recorded by the decorator.
- Native synchronous execution runs the supplier on the caller's thread.
- Opening rejects new attempts; it does not stop attempts that already started.

## Tune It for Production

A checkout replica is one running copy of the application. Each replica has its own registry, so one can reject carrier traffic while another is still admitting it. That is usually a useful trade: deciding locally requires no network hop or shared store. The cost is that a breaker state describes what one process has seen, not the carrier's health for the whole fleet.

```mermaid
flowchart LR
    L["Load balancer"] --> A["Checkout replica A"]
    L --> B["Checkout replica B"]
    A --> X["Breaker A is open; wait still in progress"]
    B --> Y["Breaker B is closed"]
    X --> R["Reject without an outbound attempt"]
    Y --> C["Admit the carrier attempt"]
```
1. `Load balancer` sends requests to `Checkout replica A` and `Checkout replica B`. Each receives its own share of traffic and observes its own carrier outcomes.
2. `Checkout replica A` checks its breaker during the open wait. A request arriving after the wait could instead trigger half-open and obtain a probe permit.
3. `Checkout replica B` checks its closed breaker. It has not met the conditions for opening, or it has already recovered.
4. Replica A rejects the request without starting an outbound attempt.
5. Replica B admits the carrier attempt and continues collecting outcomes under its own policy.

### Two ways to erase the signal

The first mistake is allocating a breaker for every request. The name is a label, not a global key that makes independently constructed objects share state. The second is translating an upstream exception inside the supplier into a normal return. That hides the failure from the breaker and, in this example, mistakes an outage for no coverage.

```java
package com.example.shipping;

import java.util.Optional;

import io.github.resilience4j.circuitbreaker.CircuitBreaker;

final class ShippingBreakerMistakes {
    Optional<ShippingQuote> newBreakerPerRequest(CarrierQuoteClient carrier, String postalCode) {
        return CircuitBreaker.ofDefaults("shippingQuote") // Wrong: starts with an empty sample.
                .executeSupplier(() -> carrier.quote(postalCode));
    }

    Optional<ShippingQuote> hideFailure(
            CircuitBreaker breaker, CarrierQuoteClient carrier, String postalCode) {
        return breaker.executeSupplier(() -> {
            try {
                return carrier.quote(postalCode);
            } catch (ShippingProviderUnavailable unavailable) {
                return Optional.empty(); // Wrong: the breaker records a normal return.
            }
        });
    }
}
```

The right placement is in the runnable example: `ShippingQuoteGateway` retains the configured registry instance, and `CheckoutShippingController` translates unavailability after the guard records the attempt. Keep the protected operation narrow. If the supplier also writes an order to a database, a local database failure can look like carrier trouble and stop perfectly healthy quote calls.

Choose names for operations that should share a failure decision. A single carrier breaker can make sense for requests that go to the same backend and fail together. A breaker per customer or postal code usually fragments the evidence, so few instances reach the minimum sample, and creates a growing number of state objects and metrics labels. On the other hand, don't make two unrelated carriers share a breaker just because both return shipping prices.

### Read the signals together

Watch failed attempts, slow attempts, and rejected calls separately. If only failed attempts fall while rejected calls rise, the carrier has not necessarily recovered. Checkout may simply have stopped calling it. Compare breaker measurements with checkout's customer-facing `503` rate and the carrier client's latency. Keep management endpoints off the public listener in a deployed service.

Think about traffic *per replica* when choosing the minimum sample. At low traffic, ten outcomes can take a long time to accumulate, and a count-based window can retain old incidents for longer than you intended. Under a burst, the sample can turn over quickly, but many requests may already be waiting by the time the first ten finish. Tune for both patterns rather than assuming that the same sample represents the same amount of wall-clock time.

A restart discards the old in-memory state. Restarting the fleet during a carrier outage can therefore renew traffic to the carrier before each replica gathers enough evidence to open again. Similarly, four half-open permits are four *per breaker*, not four fleet-wide. At low traffic, the half-open sample can take time to fill; at high traffic, several replicas can probe the carrier at once.

**Key points**
- Reuse a breaker within each process, but do not assume replicas agree.
- Record upstream failures before translating them into customer-facing responses.
- Pick sample sizes and breaker names using traffic per replica and real failure boundaries.

## What a Circuit Breaker Is NOT

The same carrier incident can raise four different questions. Each question needs its own policy. Giving one policy another policy's job is how a checkout service ends up with an open breaker and still has too many requests waiting.

```mermaid
flowchart LR
    A["Should this dependency call start?"] --> B["Circuit breaker"]
    C["How long can this wait?"] --> D["Timeout"]
    E["How many calls can be in flight?"] --> F["Bulkhead"]
    G["Should a failed call be tried again?"] --> H["Retry policy"]
```
1. `Should this dependency call start?` goes to `Circuit breaker`, which admits or rejects based on state and recent outcomes.
2. `How long can this wait?` goes to `Timeout`, which applies a time bound to an operation or to a particular stage of it.
3. `How many calls can be in flight?` goes to `Bulkhead`, which limits how much concurrent work one dependency may consume.
4. `Should a failed call be tried again?` goes to `Retry policy`, which decides whether to make another attempt within the caller's budget.

### A Timeout

The 350-millisecond slow-call threshold marks an outcome after the attempt finishes. It does not interrupt the attempt at 350 milliseconds. In the example, `setConnectTimeout` and `setReadTimeout` govern specific stages of the HTTP call. A read timeout is not a total checkout deadline; a response that keeps delivering data can take longer than one read timeout to finish.

### A Bulkhead

A **bulkhead** is a limit that keeps one dependency from consuming all the capacity available to other work. A 20-outcome window is not a limit of 20 in-flight calls. If 80 requests arrive while the breaker is closed and none has finished, the breaker can admit all 80. If checkout needs a concurrency cap, configure one explicitly; the half-open permit count is only for recovery probes.

### A Retry Loop

The gateway makes either one carrier attempt or none. A **retry** makes another attempt after an eligible failure. If you later add retries, decide what the breaker should measure: guarding each attempt lets it see each carrier failure; guarding the whole retry operation measures the final result and the total time spent inside it. Do not blindly retry `CallNotPermittedException`; it means the breaker deliberately declined to start work.

**Key points**
- A slow-call threshold measures duration; it does not enforce a deadline.
- A sliding window remembers outcomes; it does not cap concurrent calls.
- Retrying changes the traffic and the evidence a breaker sees.

## Putting It All Together

Consider a sequential incident with the settings from the example. Ten attempts finish: five fail quickly and five return fast quotes. The tenth completion gives the breaker enough evidence to evaluate the sample. The 50% failure rate opens it even though none of those attempts was slow.

```mermaid
flowchart TD
    A["Ten attempts complete"] --> B["Five failures open the breaker"]
    B --> C["Next request receives 503 without HTTP"]
    C --> D["New traffic supplies four probes after the wait"]
    D --> E["Three fast quotes and one fast failure"]
    E --> F["Breaker closes with a fresh window"]
```
1. `Ten attempts complete` means the closed breaker reaches its minimum sample size.
2. `Five failures open the breaker` because five out of ten reaches the configured 50% failure threshold.
3. `Next request receives 503 without HTTP` because it arrives during the open wait and the controller translates the rejection.
4. `New traffic supplies four probes after the wait` means checkout requests, not a timer job, perform the four trial calls when permission becomes available.
5. `Three fast quotes and one fast failure` yields a 25% failure rate and a 0% slow-call rate for the probe sample.
6. `Breaker closes with a fresh window` because both probe rates are below their thresholds. Normal admission resumes without counting the old failures in the new closed window.

Test the admission behavior without a real carrier or a ten-second sleep. This test uses a four-call closed sample and two probes to keep the scenario short. It advances an already-open breaker explicitly so the test exercises recovery decisions without depending on elapsed wall-clock time. The running application's wait behavior can be observed separately using the debugger and local requests.

Place this test in `src/test/java/com/example/shipping/ShippingCircuitBreakerTest.java`.

```java
package com.example.shipping;

import java.time.Duration;

import io.github.resilience4j.circuitbreaker.CallNotPermittedException;
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import io.github.resilience4j.circuitbreaker.CircuitBreakerConfig;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.fail;

class ShippingCircuitBreakerTest {
    @Test
    void opensAtThresholdRejectsWorkAndClosesAfterGoodProbes() {
        CircuitBreakerConfig config = CircuitBreakerConfig.custom()
                .slidingWindowSize(4)
                .minimumNumberOfCalls(4)
                .failureRateThreshold(50)
                .permittedNumberOfCallsInHalfOpenState(2)
                .waitDurationInOpenState(Duration.ofDays(1))
                .build();
        CircuitBreaker breaker = CircuitBreaker.of("shippingQuote", config);

        for (int attempt = 0; attempt < 2; attempt++) {
            assertThrows(ShippingProviderUnavailable.class, () ->
                    breaker.executeSupplier(() -> {
                        throw new ShippingProviderUnavailable("Carrier unavailable");
                    }));
        }
        assertEquals(CircuitBreaker.State.CLOSED, breaker.getState());

        assertEquals("quote", breaker.executeSupplier(() -> "quote"));
        assertEquals("quote", breaker.executeSupplier(() -> "quote"));
        assertEquals(CircuitBreaker.State.OPEN, breaker.getState());

        assertThrows(CallNotPermittedException.class, () ->
                breaker.executeSupplier(() -> fail("Open breaker ran the supplier")));

        breaker.transitionToHalfOpenState(); // Advance explicitly rather than sleep.
        assertEquals("quote", breaker.executeSupplier(() -> "quote"));
        assertEquals(CircuitBreaker.State.HALF_OPEN, breaker.getState());
        assertEquals("quote", breaker.executeSupplier(() -> "quote"));
        assertEquals(CircuitBreaker.State.CLOSED, breaker.getState());
    }
}
```

```bash
mvn -Dtest=ShippingCircuitBreakerTest test
```

The most important assertion is not the enum value. It is that the supplier must not run while the breaker denies permission. That is the behavior that protects checkout during the outage. When you review another call site, trace the same boundary: what code is skipped, which outcome reaches the breaker, and what the customer sees when checkout cannot get an answer.

**Key points**
- Test that rejection skips the outbound operation, not just that the state reads `OPEN`.
- Test recovery with a fresh probe sample instead of assuming one success restores traffic.
- Keep customer responses honest and preserve the operational distinction between failed attempts and rejected ones.
