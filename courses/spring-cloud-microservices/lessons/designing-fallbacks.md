# Designing Fallbacks

At 10:00, a shopper opens the page for `CHAIR-42`. The storefront asks Inventory how many chairs are available. Inventory reports seven, and the page shows seven.

Twenty seconds later, Inventory stops responding. The storefront catches the timeout and substitutes zero. The page now says “Sold out,” even though nobody counted the chairs again. The page loaded successfully, but it gave the shopper the wrong answer.

The team changes what the page promises. If Inventory is temporarily unreachable, the page can show a recent count with the time it was observed. If that count is too old, the page says availability is unknown. Neither answer tells the shopper that a chair has been set aside.

Checkout keeps a different rule. It asks Inventory to reserve a chair, an operation that sets aside a unit for the order. If checkout cannot confirm the reservation, it does not turn yesterday’s count, or even a count from ten seconds ago, into permission to complete the order.

**A fallback is a predefined response to a specific failure that preserves what the caller can safely assume, even when the normal answer is unavailable.**

## Decide What Can Degrade

Start with the caller’s decision. The product page helps a shopper decide whether to keep browsing. Checkout commits the business to supplying an item. The product page can tolerate uncertainty that checkout cannot. A fallback that works for one would break the contract of the other.

Give the display endpoint three outcomes. `LIVE` means Inventory answered this request with a usable count. `LAST_KNOWN` means the storefront reused a count from a previous successful lookup; the answer includes when Inventory observed it. `UNKNOWN` means there is no count the storefront can safely show. Zero is a valid count, not a fourth way of saying “I don’t know.”

```mermaid
flowchart LR
    Page["Product page"] --> Display["Stock display"]
    Display --> Live["LIVE with count"]
    Display --> Prior["LAST_KNOWN with time"]
    Display --> Unknown["UNKNOWN without count"]
    Checkout["Checkout"] --> Reservation["Inventory reservation"]
```

1. The **Product page** calls **Stock display** because it needs information, not a promise that stock is held.
2. **Stock display** returns **LIVE with count** when Inventory provides a usable observation for this request.
3. **Stock display** returns **LAST_KNOWN with time** after an eligible failure if a recent observation exists, so the page can label the number as historical.
4. **Stock display** returns **UNKNOWN without count** when it cannot use a previous observation. The page must not render that as sold out.
5. **Checkout** asks for an **Inventory reservation** because only the service that controls stock can confirm that a unit has been set aside.

The original bug is easy to write. The method below returns an integer for both a successful lookup and a lookup that throws a `RuntimeException`, so the caller cannot distinguish a verified zero from a substituted zero.

```java
package com.example.stock;

public final class UnsafeStockReader {

    private final InventoryGateway gateway;

    public UnsafeStockReader(InventoryGateway gateway) {
        this.gateway = gateway;
    }

    public int available(String sku) {
        try {
            return gateway.fetch(sku).available();
        } catch (RuntimeException failure) {
            return 0; // A failed lookup now looks like a verified zero.
        }
    }
}
```

The catch also hides errors that the team should investigate, such as an invalid response. The correction is not to pick a more believable default. It is to change the result so the caller can act differently when the service knows less.

For this endpoint, the team agrees on a freshness window: a count is usable only when its observation is less than 60 seconds old. This is a product decision, not a library default. The policy allows `LAST_KNOWN` only after selected availability failures. A `404` that means “this SKU does not exist” remains a `404`, even if the storefront remembers a count for it. A response the storefront cannot interpret remains a failure. The service does not get to replace either with a convenient historical answer.

**Key points**
- Decide what the caller must be able to assume before choosing a fallback.
- Represent unknown explicitly; neither zero nor a successful HTTP status tells the whole story.
- Choose which failures permit degradation and how old the substitute may be.

## Implement the Read Policy

Keep two decisions separate. The HTTP adapter translates an Inventory call into a sample or a named failure. The read policy decides whether that failure allows a substitute. This separation keeps HTTP status codes out of the product rule and gives you a way to test the rule without a network.

In this example, Inventory serves a single warehouse and returns `available` and `observedAt` from `GET /inventory/{sku}`. `observedAt` is when Inventory observed the count, not when the count last changed. A new lookup can report the same quantity with a newer observation time.

```mermaid
flowchart TD
    Call["Inventory call result"] --> Sample["Valid HTTP 200 sample"]
    Call --> Temporary["Eligible availability failure"]
    Call --> Missing["SKU not found"]
    Call --> Invalid["Other unusable result"]
    Temporary --> Lookup["Local snapshot lookup"]
```

1. **Inventory call result** becomes **Valid HTTP 200 sample** when the response has the required fields and the observation passes the freshness rule.
2. **Inventory call result** becomes **Eligible availability failure** for the explicitly selected status codes, connection failures, and timeouts.
3. **Inventory call result** becomes **SKU not found** for a `404` under this upstream API contract. The storefront returns `404`, not a remembered count.
4. **Inventory call result** becomes **Other unusable result** for failures such as a forbidden response, malformed JSON, or a future observation. The storefront reports an upstream failure.
5. Only **Eligible availability failure** triggers **Local snapshot lookup**. A snapshot is a saved copy of a previous successful observation.

Use the Spring Boot `4.2.0` starter parent and set `java.version` to `25` in your Maven project. Add these dependencies:

```xml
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
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-webmvc-test</artifactId>
        <scope>test</scope>
    </dependency>
</dependencies>
```

The gateway is the interface the read policy calls. Its sample uses `Integer` rather than `int` so a missing quantity cannot quietly become zero during JSON decoding. The constructor rejects missing and negative values.

```java
package com.example.stock;

import java.time.Instant;
import java.util.Objects;

public interface InventoryGateway {

    StockSample fetch(String sku);

    record StockSample(Integer available, Instant observedAt) {
        public StockSample {
            Objects.requireNonNull(available, "available");
            Objects.requireNonNull(observedAt, "observedAt");
            if (available < 0) {
                throw new IllegalArgumentException("available must not be negative");
            }
        }
    }
}
```

```java
package com.example.stock;

public final class InventoryCallException extends RuntimeException {

    public enum Kind {
        TEMPORARY, NOT_FOUND, BAD_UPSTREAM
    }

    private final Kind kind;

    public InventoryCallException(Kind kind, String message, Throwable cause) {
        super(message, cause);
        this.kind = kind;
    }

    public Kind kind() {
        return kind;
    }
}
```

The adapter uses an allowlist: only the named failures qualify. In particular, a `403` might mean the storefront’s service credentials changed; serving an old count would hide a fault the team needs to fix. The adapter keeps the original exception when it has one and does not copy upstream error bodies into the storefront response.

```java
package com.example.stock;

import java.net.ConnectException;
import java.net.SocketTimeoutException;

import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;

import com.example.stock.InventoryCallException.Kind;

public final class HttpInventoryGateway implements InventoryGateway {

    private final RestClient client;

    public HttpInventoryGateway(RestClient client) {
        this.client = client;
    }

    @Override
    public StockSample fetch(String sku) {
        try {
            StockSample sample = client.get()
                    .uri("/inventory/{sku}", sku)
                    .retrieve()
                    .onStatus(status -> status.value() != 200, (request, response) -> {
                        int status = response.getStatusCode().value();
                        Kind kind = switch (status) {
                            case 502, 503, 504 -> Kind.TEMPORARY;
                            case 404 -> Kind.NOT_FOUND;
                            default -> Kind.BAD_UPSTREAM;
                        };
                        throw new InventoryCallException(kind, "Inventory HTTP " + status, null);
                    })
                    .body(StockSample.class);

            if (sample == null) {
                throw new InventoryCallException(
                        Kind.BAD_UPSTREAM, "Inventory returned no sample", null);
            }
            return sample;
        } catch (RestClientException failure) {
            Kind kind = isAvailabilityFailure(failure) ? Kind.TEMPORARY : Kind.BAD_UPSTREAM;
            throw new InventoryCallException(kind, "Inventory call failed", failure);
        }
    }

    private static boolean isAvailabilityFailure(Throwable failure) {
        for (Throwable cause = failure; cause != null; cause = cause.getCause()) {
            if (cause instanceof ConnectException || cause instanceof SocketTimeoutException) {
                return true;
            }
        }
        return false;
    }
}
```

Use a local cache, an in-process store of recent values. A JDK `LinkedHashMap` in access order keeps the least recently accessed entry first, so the store can remove it when a write exceeds the size limit. The read policy separately checks the observation time to enforce the 60-second promise. Those are different jobs: an entry written just now might already describe an old observation.

```java
package com.example.stock;

import java.util.LinkedHashMap;

import com.example.stock.InventoryGateway.StockSample;

public final class InventorySnapshots {

    private final int maximumSize;
    private final LinkedHashMap<String, StockSample> entries =
            new LinkedHashMap<>(16, 0.75f, true);

    public InventorySnapshots(int maximumSize) {
        if (maximumSize < 1) {
            throw new IllegalArgumentException("maximumSize must be positive");
        }
        this.maximumSize = maximumSize;
    }

    public synchronized void merge(String sku, StockSample sample) {
        entries.merge(sku, sample, (previous, incoming) ->
                incoming.observedAt().isAfter(previous.observedAt()) ? incoming : previous);
        if (entries.size() > maximumSize) {
            entries.pollFirstEntry();
        }
    }

    public synchronized StockSample getIfPresent(String sku) {
        return entries.get(sku);
    }

    public synchronized void invalidate(String sku) {
        entries.remove(sku);
    }
}
```

```java
package com.example.stock;

import java.time.Instant;

public record StockView(Source source, Integer available, Instant observedAt) {

    public enum Source {
        LIVE, LAST_KNOWN, UNKNOWN
    }
}
```

```java
package com.example.stock;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;

import org.springframework.stereotype.Service;

import com.example.stock.InventoryCallException.Kind;
import com.example.stock.InventoryGateway.StockSample;
import com.example.stock.StockView.Source;

@Service
public final class InventoryReader {

    private static final Duration MAX_AGE = Duration.ofSeconds(60);

    private final InventoryGateway gateway;
    private final InventorySnapshots snapshots;
    private final Clock clock;

    public InventoryReader(InventoryGateway gateway, InventorySnapshots snapshots, Clock clock) {
        this.gateway = gateway;
        this.snapshots = snapshots;
        this.clock = clock;
    }

    public StockView read(String sku) {
        StockSample sample;
        try {
            sample = gateway.fetch(sku);
        } catch (InventoryCallException failure) {
            if (failure.kind() == Kind.NOT_FOUND) {
                snapshots.invalidate(sku);
            }
            if (failure.kind() != Kind.TEMPORARY) {
                throw failure; // Other failures must not read the fallback cache.
            }
            return fallback(sku);
        }

        if (!isFresh(sample, clock.instant())) {
            throw new InventoryCallException(
                    Kind.BAD_UPSTREAM, "Inventory observation is stale or in the future", null);
        }

        snapshots.merge(sku, sample);
        return view(Source.LIVE, sample);
    }

    private StockView fallback(String sku) {
        StockSample cached = snapshots.getIfPresent(sku);
        if (cached == null || !isFresh(cached, clock.instant())) {
            return new StockView(Source.UNKNOWN, null, null);
        }
        return view(Source.LAST_KNOWN, cached);
    }

    private static boolean isFresh(StockSample sample, Instant now) {
        Duration age = Duration.between(sample.observedAt(), now);
        return !age.isNegative() && age.compareTo(MAX_AGE) < 0;
    }

    private static StockView view(Source source, StockSample sample) {
        return new StockView(source, sample.available(), sample.observedAt());
    }
}
```

The controller returns `200` for all three display outcomes because the endpoint promises a view of what is known, not a confirmed count. Other failures get HTTP error statuses. `Cache-Control: no-store` tells HTTP caches not to store these responses; an intermediary must not replay a historical view after the storefront would have stopped serving it.

```java
package com.example.stock;

import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public final class StockController {

    private final InventoryReader reader;

    public StockController(InventoryReader reader) {
        this.reader = reader;
    }

    @GetMapping("/storefront/stock/{sku}")
    public ResponseEntity<StockView> stock(@PathVariable("sku") String sku) {
        try {
            return ResponseEntity.ok()
                    .cacheControl(CacheControl.noStore())
                    .body(reader.read(sku));
        } catch (InventoryCallException failure) {
            HttpStatus status = switch (failure.kind()) {
                case NOT_FOUND -> HttpStatus.NOT_FOUND;
                case BAD_UPSTREAM -> HttpStatus.BAD_GATEWAY;
                case TEMPORARY -> HttpStatus.SERVICE_UNAVAILABLE;
            };
            return ResponseEntity.status(status)
                    .cacheControl(CacheControl.noStore())
                    .build();
        }
    }
}
```

Wire the request factory explicitly so you know which transport the adapter uses. The connect timeout limits a connection attempt; the read timeout limits a blocking read. Neither setting is a deadline for the entire storefront request.

```java
package com.example.stock;

import java.net.URI;
import java.time.Clock;
import java.time.Duration;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

@SpringBootApplication
@EnableConfigurationProperties(StockApplication.InventorySettings.class)
public class StockApplication {

    public static void main(String[] args) {
        SpringApplication.run(StockApplication.class, args);
    }

    @Bean
    Clock inventoryClock() {
        return Clock.systemUTC();
    }

    @Bean
    InventorySnapshots inventorySnapshots() {
        return new InventorySnapshots(10_000);
    }

    @Bean
    InventoryGateway inventoryGateway(InventorySettings settings) {
        var factory = new SimpleClientHttpRequestFactory();
        factory.setConnectTimeout(settings.connectTimeout());
        factory.setReadTimeout(settings.readTimeout());

        RestClient client = RestClient.builder()
                .baseUrl(settings.baseUrl().toString())
                .requestFactory(factory)
                .build();
        return new HttpInventoryGateway(client);
    }

    @ConfigurationProperties("inventory")
    public record InventorySettings(URI baseUrl, Duration connectTimeout, Duration readTimeout) {
    }
}
```

`application.yml`:

```yaml
inventory:
  base-url: http://localhost:8081
  connect-timeout: 150ms
  read-timeout: 250ms
```

**Key points**
- Translate transport failures in the adapter; choose fallback behavior in the read policy.
- Cache only observations you could have returned as live.
- Enforce the freshness promise against the observation time, not the cache insertion time.

## Under the Hood

At startup, Spring creates the `StockController` and `InventoryReader` beans and supplies their constructor arguments. The `@Bean` methods build the request factory, the `RestClient`, the gateway, and the empty snapshot cache. These objects are shared by requests to this application instance. For incoming HTTP, Spring MVC’s `RequestMappingHandlerMapping` records which controller method matches `GET /storefront/stock/{sku}`. For outgoing HTTP, the client already has a base URL and a factory, but it has not made an Inventory request.

```mermaid
sequenceDiagram
    participant MVC as MVC
    participant Reader as Reader
    participant Client as RestClient
    participant Origin as Inventory
    participant Cache as Snapshots
    MVC->>Reader: Read CHAIR-42 via controller
    Reader->>Client: Fetch via gateway
    Client->>Origin: GET /inventory/CHAIR-42
    alt HTTP 200 with usable sample
        Origin-->>Client: 200 and sample
        Client-->>Reader: StockSample via gateway
        Reader->>Cache: Merge newer observation
        Cache-->>Reader: Merge complete
        Reader-->>MVC: LIVE via controller
    else HTTP 503
        Origin-->>Client: 503
        Client-->>Reader: TEMPORARY via gateway
        Reader->>Cache: Get CHAIR-42
        Cache-->>Reader: Snapshot or miss
        Reader-->>MVC: LAST_KNOWN or UNKNOWN
    end
```

1. **MVC** matches the storefront URL, binds `CHAIR-42` to `sku`, and invokes the controller, which calls **Reader**.
2. **Reader** calls the gateway, which prepares a GET with **RestClient**. The terminal `body` call executes it.
3. **RestClient** sends the request to **Inventory** through its configured request factory. The storefront request thread waits for the result.
4. In the `200` branch, **Inventory** returns a sample. **RestClient** decodes it, and the gateway returns a `StockSample` to **Reader**.
5. **Reader** checks the sample’s age. A stale or future observation produces `BAD_UPSTREAM`, which the controller maps to HTTP `502`. For a fresh sample, **Reader** calls **Snapshots** to insert it if the SKU is absent or replace the cached value if the incoming timestamp is newer. **Reader** then supplies `LIVE` with the incoming sample through the controller, even if the cache retained a different sample.
6. In the `503` branch, **Inventory** returns the status. The gateway’s status handler, called by **RestClient**, throws a failure marked `TEMPORARY`, which **Reader** catches.
7. **Reader** asks **Snapshots** for `CHAIR-42`. The cache returns a sample or a miss without contacting another service.
8. **Reader** returns `LAST_KNOWN` to **MVC** if the sample is still fresh; for a miss or an expired observation, it returns `UNKNOWN`. The controller supplies the HTTP headers and MVC writes the response.

On entry, `DispatcherServlet` uses the matching handler and delegates its invocation to `RequestMappingHandlerAdapter`. The servlet container supplies the request thread. There is no asynchronous handoff in this example: the same thread invokes the controller, calls Inventory, and makes the fallback decision.

On the outbound path, `get()` and `uri(...)` describe the request. `retrieve()` gives you a `RestClient.ResponseSpec` for handling the response. The terminal `body(StockSample.class)` tells Spring both to perform the exchange and what to decode. The `DefaultRestClient` implementation obtains a request from `SimpleClientHttpRequestFactory`. This factory uses the JDK’s `HttpURLConnection`; calling `ClientHttpRequest.execute()` sends the request and obtains the response.

When the exchange yields a status, the registered `onStatus` handler gets a chance to reject it before Spring converts it to a sample. A `503` causes the handler to throw `InventoryCallException`, so no error payload is decoded as a stock count. On a `200`, an `HttpMessageConverter` reads JSON into the record using Jackson. A socket failure can happen while opening the connection or while reading the response. The adapter inspects the cause chain of the client exception rather than assuming that every client exception is a timeout.

The cache stores an immutable `StockSample` per SKU. The `InventorySnapshots` instance lock covers each merge and any resulting eviction: as long as an entry remains mapped, a later-finishing request with an older observation cannot overwrite the newer cached observation. A fallback lookup takes the same lock because a hit changes the map’s access order. After the lookup releases the lock, the reader checks the clock. The fallback does not call Inventory again or write the old sample back. Repeated failures can change eviction order, but they cannot refresh the observation time.

Finally, MVC uses an HTTP message converter to serialize the `StockView` in the controller’s `ResponseEntity`. `UNKNOWN` still takes that normal response path, but carries no quantity. A noneligible `InventoryCallException` takes the controller’s explicit error path. Exceptions of other types are not caught by this controller. There is no annotation or interceptor selecting the substitute; the branch in `InventoryReader` makes that decision.

### See It Yourself

Set breakpoints in `HttpInventoryGateway.fetch`, inside the `onStatus` callback, and at the start of `InventoryReader.fallback`. With Inventory running, make a request against the storefront. Then have Inventory return `503` for the same SKU and repeat before the observation is 60 seconds old.

```bash
curl -i http://localhost:8080/storefront/stock/CHAIR-42
```

On the `200` call, step out of `body` and inspect the sample before the merge. On the `503` call, inspect the exception kind in `InventoryReader` and check that execution reaches `fallback` without reaching the merge. If you step into Spring and the JDK on the first call, compare the thread at `ClientHttpRequest.execute()` with the thread in the controller. They are the same request thread in this setup.

**Key points**
- Startup builds the client and empty cache; the terminal `body` call performs the exchange for each request.
- Status handling precedes conversion of the response into a stock sample.
- Fallback is a local read on the original request thread, not a second Inventory call.

## Make Degradation Safe Under Load

A fast fallback does not make a slow primary attempt cheap. By the time the reader checks its cache, the servlet thread has already waited for Inventory. If 400 requests per second each spend 250 milliseconds waiting, that phase alone occupies about 100 threads on average while those conditions hold. If requests arrive faster than workers become free, callers can time out waiting for a worker before the fallback code ever runs.

```mermaid
flowchart LR
    Traffic["Product page traffic"] --> Slow["Slow Inventory call"]
    Slow --> Workers["Occupied request workers"]
    Slow --> Decision["Fallback after failure"]
    Decision --> Local["Local snapshot lookup"]
    Decision --> Remote["Remote backup alternative"]
    Remote --> Wait["More network waiting"]
```

1. **Product page traffic** generates a **Slow Inventory call** per request when the policy still attempts Inventory and the upstream is slow.
2. Each **Slow Inventory call** contributes to **Occupied request workers** until it finishes. Waiting consumes capacity even though the worker is not doing useful computation.
3. A **Slow Inventory call** that ends in an eligible failure reaches **Fallback after failure**. The time it already spent waiting cannot be recovered.
4. **Fallback after failure** uses **Local snapshot lookup** in this implementation, so the fallback does not add a network hop.
5. **Fallback after failure** could instead use the **Remote backup alternative**, but that adds a dependency precisely when traffic shifts to the fallback.
6. The **Remote backup alternative** can cause **More network waiting** if it is slow or saturated, making the original incident worse.

Work backward from the caller’s deadline, the latest time an answer is useful. Leave time for routing, the primary attempt, the fallback, and returning the response. Do not add `150ms` and `250ms` and call the result an end-to-end guarantee: a response can require several reads, and work outside those socket operations also takes time. Choose and test a deadline at the right boundary. Under sustained failure, limit how much primary work the service accepts, or it may never reach the inexpensive branch quickly enough.

A local cache buys independence from the network at the cost of coverage. Each running copy of the storefront has its own cache. A new copy starts empty, two copies can have different observations, and the size policy can evict a useful SKU before it reaches 60 seconds. `UNKNOWN` therefore has to be a supported outcome on the busiest day, not just a theoretical branch.

The size limit caps the number of stored samples, but it does not remove entries when they become stale. The 60-second check keeps those entries out of responses. Cache operations take one shared lock, so a surge of fallback lookups can introduce contention even without network I/O. Keep HTTP calls outside that lock and measure lookup latency under outage traffic before using this store on a high-throughput endpoint.

The cache key must mean the same thing on the primary and fallback paths. Here `sku` is enough because the sample covers public stock in one warehouse. If Inventory returns different quantities by warehouse, the warehouse belongs in the key. If the answer depends on permissions, a better key does not necessarily make old data safe: a cached answer cannot tell you that access has since been revoked.

The freshness rule also depends on the storefront and Inventory agreeing on time. This example rejects a future observation instead of letting it dominate the cache. Monitor clock skew and decide explicitly if you can tolerate any. Likewise, invalidating a snapshot on `404` helps, but it is not a deletion guarantee: a concurrent, older `200` might arrive after the invalidation and repopulate the entry. If serving a deleted item is unacceptable, use an authoritative deletion signal with ordering, or do not serve historical stock for that item.

Finally, measure what shoppers actually got. A chart of `2xx` responses counts `LIVE`, `LAST_KNOWN`, and `UNKNOWN` together. Count them separately, track the causes that triggered fallback, and watch the share of requests returning a live answer. Use a fixed set of labels such as outcome and failure kind; keep SKUs and request identifiers out of metric labels so the number of time series does not grow with traffic.

**Key points**
- Budget for the failed attempt, not just the time spent in fallback.
- Treat a cold cache, a cache miss, and a stale observation as normal outcomes.
- Measure degraded answers separately from live answers, even when both return `200`.

## What a Fallback Is NOT

### Not a Retry

A retry repeats the same operation in the hope that it will succeed. A fallback changes what the caller gets when a normal answer is not available. Retrying is useful only if another attempt has a reasonable chance of succeeding and fits the deadline. Retrying into the same overloaded Inventory service spends more of the caller’s time before the storefront can return a sample it already has.

### Not a Circuit Breaker

A circuit breaker stops admitting primary calls when its failure policy says continuing is likely to make matters worse. It decides whether to attempt the call; it does not decide whether a 45-second-old count is meaningful. If you add a breaker to this example, put it around the Inventory attempt. Decide explicitly whether breaker rejection qualifies for a snapshot lookup. Keep the fallback outside its measurement boundary, or a successful cache hit can hide a failed Inventory call from the breaker.

```mermaid
flowchart LR
    Read["Read policy"] --> Guard["Circuit breaker"]
    Guard -->|Allows| Attempt["Primary attempt"]
    Guard -->|Eligible rejection| Fallback["Fallback policy"]
    Attempt -->|Usable| Live["Live answer"]
    Attempt -->|Eligible failure| Fallback
    Attempt -->|Other failure| Error["Error response"]
    Fallback --> Display["Historical or unknown answer"]
```

1. **Read policy** consults the **Circuit breaker** if one is configured for this dependency.
2. When the **Circuit breaker** allows the call, the storefront makes the **Primary attempt**.
3. When the **Circuit breaker** rejects the call and the policy treats that rejection as eligible, the storefront invokes **Fallback policy** without contacting Inventory.
4. A usable **Primary attempt** gives the caller a **Live answer**.
5. An eligible failure from the **Primary attempt** invokes **Fallback policy**, while any other failure takes the **Error response** path.
6. **Fallback policy** supplies a **Historical or unknown answer** based on the evidence available. Its result is not counted as a successful Inventory call.

### Not a Backup Write

A reservation timeout means checkout did not receive confirmation. It does not prove that Inventory failed to reserve the chair. Sending an uncoordinated write to a backup can reserve the same stock twice or leave a reservation the shopper never learns about. If the business supports a pending checkout, return pending only after durably recording work that the system can recover and reconcile. Otherwise, report that checkout could not confirm the reservation. A cached count cannot authorize a write.

**Key points**
- A retry makes another attempt; a fallback changes the answer.
- A breaker controls admission to the primary dependency, not the meaning of a degraded response.
- Never convert an unconfirmed write into a confirmed business outcome.

## Putting It All Together

Test the boundary between “old but allowed” and “too old” before testing a long outage. Inject a `Clock` so a test can move from 59 to 60 seconds without sleeping. The snapshot store does not expire entries automatically, so this test proves the read policy rejects an old observation even when storage still has a copy.

```mermaid
flowchart LR
    Live["Inventory reports seven"] --> Fresh["Failure at 59 seconds"]
    Fresh --> Old["Failure at 60 seconds"]
    Old --> Recovery["Inventory answers again"]
    Live --> Missing["Inventory returns 404 instead"]
```

1. **Inventory reports seven** produces `LIVE` and saves the observation for the SKU.
2. **Failure at 59 seconds** produces `LAST_KNOWN` with seven and the original timestamp. Returning it does not reset its age.
3. **Failure at 60 seconds** produces `UNKNOWN`, even if the entry is still in the cache.
4. **Inventory answers again** produces `LIVE` using the new observation, without waiting for the old entry to leave the cache.
5. **Inventory returns 404 instead** is a separate path from a warm cache. The reader propagates `NOT_FOUND`, and the controller returns `404`.

The policy tests below exercise decisions using a fixed clock. The HTTP test uses `MockRestServiceServer`, an in-process test substitute for the upstream HTTP exchange, to verify that the real gateway distinguishes `503` from `403`. It tests status handling without opening sockets; it does not measure timeout behavior.

```java
package com.example.stock;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.requestTo;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withStatus;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;

import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestClient;

import com.example.stock.InventoryCallException.Kind;
import com.example.stock.InventoryGateway.StockSample;
import com.example.stock.StockView.Source;

class InventoryFallbackTest {

    private static final String SKU = "CHAIR-42";
    private static final Instant OBSERVED = Instant.parse("2026-11-30T10:00:00Z");

    private final InventorySnapshots snapshots = new InventorySnapshots(10_000);

    @Test
    void servesFreshSnapshotThenDropsItAtTheBoundary() {
        warmCache();

        assertEquals(new StockView(Source.LAST_KNOWN, 7, OBSERVED),
                reader(failing(Kind.TEMPORARY), OBSERVED.plusSeconds(59)).read(SKU));
        assertEquals(new StockView(Source.UNKNOWN, null, null),
                reader(failing(Kind.TEMPORARY), OBSERVED.plusSeconds(60)).read(SKU));

        Instant recoveredAt = OBSERVED.plusSeconds(61);
        assertEquals(new StockView(Source.LIVE, 3, recoveredAt),
                reader(sku -> new StockSample(3, recoveredAt), recoveredAt).read(SKU));
    }

    @Test
    void coldCacheHasNoCountToOffer() {
        assertEquals(new StockView(Source.UNKNOWN, null, null),
                reader(failing(Kind.TEMPORARY), OBSERVED).read(SKU));
    }

    @Test
    void missingSkuDoesNotUseItsFreshSnapshot() {
        warmCache();

        InventoryReader reader = reader(failing(Kind.NOT_FOUND), OBSERVED.plusSeconds(1));
        assertEquals(Kind.NOT_FOUND,
                assertThrows(InventoryCallException.class, () -> reader.read(SKU)).kind());
        assertEquals(new StockView(Source.UNKNOWN, null, null),
                reader(failing(Kind.TEMPORARY), OBSERVED.plusSeconds(2)).read(SKU));
    }

    @Test
    void serviceUnavailableQualifiesButForbiddenDoesNot() {
        RestClient.Builder builder = RestClient.builder().baseUrl("http://inventory.test");
        MockRestServiceServer server = MockRestServiceServer.bindTo(builder).build();
        InventoryGateway gateway = new HttpInventoryGateway(builder.build());

        server.expect(requestTo("http://inventory.test/inventory/CHAIR-42"))
                .andRespond(withStatus(HttpStatus.SERVICE_UNAVAILABLE));
        server.expect(requestTo("http://inventory.test/inventory/CHAIR-42"))
                .andRespond(withStatus(HttpStatus.FORBIDDEN));

        assertEquals(Kind.TEMPORARY,
                assertThrows(InventoryCallException.class, () -> gateway.fetch(SKU)).kind());
        assertEquals(Kind.BAD_UPSTREAM,
                assertThrows(InventoryCallException.class, () -> gateway.fetch(SKU)).kind());
        server.verify();
    }

    private void warmCache() {
        assertEquals(new StockView(Source.LIVE, 7, OBSERVED),
                reader(sku -> new StockSample(7, OBSERVED), OBSERVED).read(SKU));
    }

    private InventoryReader reader(InventoryGateway gateway, Instant now) {
        return new InventoryReader(gateway, snapshots, Clock.fixed(now, ZoneOffset.UTC));
    }

    private static InventoryGateway failing(Kind kind) {
        return sku -> {
            throw new InventoryCallException(kind, "Inventory test failure", null);
        };
    }
}
```

Run the focused tests with `mvn -Dtest=InventoryFallbackTest test`. Before release, test a slow dependency over real sockets at expected traffic. An immediate test `503` exercises classification, not the cost of waiting. Watch how long `LAST_KNOWN` and `UNKNOWN` responses take on a warm instance and a newly started one. The test passes only if those answers arrive in time to be useful and the page renders them honestly.

The release criterion is not “the endpoint still returns `200`.” It is that the page shows a recent observation when it has one, admits when it does not know, and never makes checkout more certain than Inventory is.

**Key points**
- Test the exact freshness cutoff, a cold cache, noneligible failures, and recovery.
- Test status classification separately from the cost of slow network calls.
- Judge the fallback by what the caller can safely do with the answer.
