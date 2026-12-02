# RestClient

At checkout, you need to know whether the warehouse can ship two units of `A-17`. The warehouse owns that answer, so your Java application sends an HTTP request to its inventory service. The first implementation works against a local server: it builds a URL, reads a JSON string, and pulls out the quantity.

Then production traffic finds the gaps. An unknown SKU returns `404`, but the code tries to read the error as inventory. A stalled response keeps the checkout request waiting. A second caller copies the first and chooses different rules for both cases. One network call has become two different definitions of what inventory means.

The fix is to give the remote call one owner. A small Java class builds the request, turns a successful response into a Java value, and distinguishes an unknown SKU from a failed call. Checkout can ask for inventory without knowing the warehouse URL or handling its HTTP status codes.

You build the HTTP client once, set its destination and connection behavior at startup, and reuse it for each request. When the warehouse slows down, you can follow the call from your Java method to the point where the calling thread waits.

**`RestClient` is Spring’s synchronous HTTP client: it lets you build a request through chained Java methods and waits on the calling thread until the response is handled or the call fails.**

## Give the Remote Call One Owner

A **service boundary** is the point where your application depends on another independently running application. An in-process call with no network dependency does not introduce failures such as an unresolvable remote hostname or a stalled HTTP response. Putting the remote call in its own class gives you one place to make those failures meaningful to the rest of your code.

Suppose the warehouse exposes `GET /v1/inventory/{sku}`. A `200 OK` response has JSON fields `sku` and `available`. A `404 Not Found` response means the SKU is unknown *under this endpoint’s contract*. A `200` with `available: 0` means the SKU is known but out of stock. A `503 Service Unavailable` means the service did not provide an answer. If you collapse all three cases to zero, checkout can no longer tell an outage from an empty shelf.

```mermaid
flowchart LR
    A["Checkout"] --> B["InventoryClient"]
    B --> C["Warehouse"]
    C --> D["200 with a quantity"]
    C --> E["404 for an unknown SKU"]
    C --> F["503 without an answer"]
```

1. **Checkout** asks **InventoryClient** for the stock associated with a SKU. It does not supply a URL or choose how HTTP errors are handled.
2. **InventoryClient** calls **Warehouse**, which owns the stock data and the response contract.
3. **Warehouse** returns **200 with a quantity** when it knows the SKU. Zero is a valid answer.
4. **Warehouse** returns **404 for an unknown SKU** when it cannot find that SKU under the agreed contract.
5. **Warehouse** returns **503 without an answer** when it cannot serve the request. The client preserves that failure instead of inventing a quantity.

The call is synchronous, also called **blocking**: the current Java thread does not proceed to its next statement while the call is in progress. That makes `RestClient` a good fit for a Spring MVC checkout endpoint that needs one remote answer before it can reply. It does not automatically make multiple calls concurrent. If a page makes three warehouse calls in a loop, it waits for each one before starting the next.

There are two Java objects to keep distinct. A `RestClient.Builder` holds mutable choices such as the base URL and request factory. A built `RestClient` is designed to be shared across threads. Configure the builder while assembling the application; use the client while handling requests. The intermediate objects returned by `get()` and `uri(...)` describe one request, so create those anew each time.

**Key points**
- Keep URLs, HTTP status handling, and response decoding in the class that owns the remote call.
- Distinguish an unknown SKU, zero stock, and a failed lookup.
- Reuse the built client; build a new request for each call.

## Build the Warehouse Client

Add Boot’s `spring-boot-starter-restclient` to the application’s Maven dependencies. The example assumes your project already uses the Spring Boot parent or imports its dependency management, which supplies versions for Boot-managed dependencies. If checkout also serves HTTP endpoints, keep its `spring-boot-starter-webmvc` dependency; the inbound server and outbound client serve different purposes.

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-restclient</artifactId>
</dependency>
```

Set the destination in `application.yml`. An environment variable can override the local default without a different application build. Use a destination controlled by deployment configuration, not a host taken from the incoming checkout request.

```yaml
warehouse:
  base-url: "${WAREHOUSE_BASE_URL:http://localhost:8081}"
```

Boot supplies a preconfigured `RestClient.Builder`. Injecting that builder lets the client inherit applicable Boot configuration and application customizations. Here you explicitly choose the JDK HTTP transport with a **request factory**, the Spring component that creates an executable HTTP request. This also makes the transport in the example independent of which other HTTP libraries happen to be on the classpath.

```mermaid
flowchart LR
    A["application.yml"] --> C["WarehouseClientConfiguration"]
    B["Boot builder"] --> C
    C --> D["warehouseRestClient"]
    D --> E["InventoryClient"]
```

1. **`application.yml`** supplies the base URL to **WarehouseClientConfiguration**, so application code does not pick a deployment hostname.
2. **Boot builder** gives **WarehouseClientConfiguration** the preconfigured starting point for the client.
3. **WarehouseClientConfiguration** builds **warehouseRestClient** with the chosen destination and request factory.
4. **warehouseRestClient** is injected into **InventoryClient**, which reuses it to perform lookups.

```java
package com.example.checkout;

import java.net.http.HttpClient;
import java.time.Duration;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

@Configuration(proxyBeanMethods = false)
public class WarehouseClientConfiguration {

    @Bean
    RestClient warehouseRestClient(
            RestClient.Builder builder,
            @Value("${warehouse.base-url}") String baseUrl) {

        HttpClient transport = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(500))
                .build();

        JdkClientHttpRequestFactory requestFactory =
                new JdkClientHttpRequestFactory(transport);
        requestFactory.setReadTimeout(Duration.ofSeconds(2));

        return builder
                .baseUrl(baseUrl)
                .requestFactory(requestFactory)
                .build();
    }
}
```

A **connect timeout** limits the time allowed to establish a new connection. It does not apply when the transport reuses an existing connection. The factory’s **read timeout** is a separate setting for waiting on the response. Do not interpret these two values as a guaranteed wall-clock limit for everything checkout does, including reading and decoding the response body. Check the behavior of the selected transport with the specific failure you care about, such as headers that arrive promptly followed by a stalled body. The values here are examples, not universal defaults.

The Java record is the response value. Its constructor checks the warehouse contract: a SKU must be present, and availability must be a nonnegative number. `Integer` lets the constructor reject a null quantity if Jackson reaches construction. With `int`, whether an omitted or null value is rejected or becomes zero depends on the mapper settings. Jackson 3 rejects explicit JSON nulls for primitives by default.

```java
package com.example.checkout;

public record InventorySnapshot(String sku, Integer available) {

    public InventorySnapshot {
        if (sku == null || sku.isBlank()) {
            throw new IllegalArgumentException("Inventory response has no SKU");
        }
        if (available == null || available < 0) {
            throw new IllegalArgumentException(
                    "Inventory response has no valid available quantity");
        }
    }
}
```

Here is the call itself. A **URI template** is a string with placeholders, such as `{sku}`, that Spring expands using supplied values. The `Accept` header states which response media type the caller wants. `retrieve()` selects Spring’s normal response handling; `body(...)` executes the call and asks for a Java value decoded from the response body.

```java
package com.example.checkout;

import java.util.Objects;
import java.util.Optional;

import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestClientResponseException;

@Component
public class InventoryClient {

    private final RestClient client;

    public InventoryClient(
            @Qualifier("warehouseRestClient") RestClient client) {
        this.client = client;
    }

    public Optional<InventorySnapshot> find(String sku) {
        Objects.requireNonNull(sku, "sku");
        if (sku.isBlank()) {
            throw new IllegalArgumentException("SKU must not be blank");
        }

        try {
            InventorySnapshot snapshot = client.get()
                    .uri("/v1/inventory/{sku}", sku)
                    .accept(MediaType.APPLICATION_JSON)
                    .retrieve()
                    .body(InventorySnapshot.class);

            if (snapshot == null) {
                throw new RestClientException("Warehouse returned no inventory body");
            }
            if (!sku.equals(snapshot.sku())) {
                throw new RestClientException("Warehouse returned a different SKU");
            }
            return Optional.of(snapshot);
        }
        catch (RestClientResponseException failure) {
            if (failure.getStatusCode().value() == 404) {
                return Optional.empty(); // Only the agreed 404 means unknown SKU.
            }
            throw failure;
        }
    }
}
```

`Optional.empty()` tells checkout that the SKU is unknown. It does not stand for “we could not find out.” Server errors, connection failures, missing bodies, and failures detected during decoding or validation propagate. The checks apply to decoded values: for example, Jackson can coerce the JSON string `"4"` to an `Integer`. If the wire contract requires a JSON number, configure Jackson to reject that coercion. Mapping those failures to a customer-facing response is a separate decision from deciding what the warehouse said.

This method also assumes the warehouse returns the same SKU spelling the caller sent. If the warehouse normalizes case or accepts aliases, change the equality check to match that contract. Enforce what the server promises, not what happened to be true in one sample response.

**Key points**
- Inject Boot’s builder and put warehouse-specific settings on a named client.
- Supply URI values separately from the template rather than assembling a path by hand.
- Define what an empty result means and reject successful responses that break the contract.

## Under the Hood

Start at the `.body(InventorySnapshot.class)` call. By that point the method chain has assembled a request description, but it has not sent the request. The distinction matters when you debug: stepping over `retrieve()` does not tell you whether the warehouse is reachable.

```mermaid
sequenceDiagram
    participant I as InventoryClient
    participant R as RestClient
    participant F as Request factory
    participant Q as JDK-backed ClientHttpRequest
    participant J as JDK HttpClient
    participant S as Spring ClientHttpResponse
    participant C as JSON converter
    I->>R: get, uri, accept, retrieve
    I->>R: body InventorySnapshot
    R->>F: Create GET request
    F-->>R: Return ClientHttpRequest
    R->>Q: Apply request headers
    R->>Q: Execute request
    Q->>J: Send HTTP request
    J-->>Q: JDK response with status, headers, and body stream
    Q-->>R: Return adapted ClientHttpResponse
    R->>R: Check status and confirm body is present
    R->>C: Read JSON body
    C-->>R: InventorySnapshot
    R->>S: Close response
    R-->>I: Return decoded value
```

1. **InventoryClient** calls **RestClient** with `get`, `uri`, `accept`, and `retrieve`. These calls select the method, expand the URI, set the header, and prepare normal response handling.
2. **InventoryClient** calls `body` on the response specification from **RestClient**. This is the operation that actually needs a response.
3. **RestClient** asks **Request factory** to create a `GET` request for the resolved URI.
4. **Request factory** returns a Spring `ClientHttpRequest`. Spring can now apply the request headers and execute it.
5. **RestClient** executes the request. The JDK-backed request adapts it to **JDK HttpClient**, which does the network work.
6. **JDK HttpClient** makes the status, headers, and body stream available through the Spring response adapter. The stream does not imply that the whole body has already arrived.
7. **RestClient** checks the status before decoding the success body. The diagram follows the `200` path; status handling can throw instead.
8. **RestClient** selects **JSON converter** using the response media type and requested Java type, then asks it to read the body.
9. **JSON converter** decodes the stream and constructs an **InventorySnapshot**, including the checks in its record constructor.
10. **RestClient** closes the response and returns the decoded value to **InventoryClient**, which checks the SKU and wraps the value in an `Optional`.

### What Exists Before the First Call

`RestClient` is the public interface. Spring builds its standard implementation, `DefaultRestClient`, through `DefaultRestClientBuilder`. At startup, your configuration method supplies the base URL and request factory and calls `build()`. The client then has the settings it needs to create requests, including a URI builder factory and a list of **message converters**. A message converter translates between an HTTP body and a Java type. With Boot’s Jackson 3 JSON support, `JacksonJsonHttpMessageConverter` is the converter for this JSON response.

The JDK `HttpClient` and the Spring request factory are also built at startup. That does not open a connection to the warehouse or prove that its hostname will resolve. A healthy checkout startup and a successful warehouse lookup are different facts. The transport can reuse connections after calls begin; building the Spring bean does not warm those connections.

### What Exists for One Lookup

`get()` creates a request specification with the HTTP method. The `uri(...)` overload passes the template and values through the configured `UriBuilderFactory`, normally `DefaultUriBuilderFactory` for a client configured with `baseUrl(...)`. It produces a `URI`, while `accept(...)` adds the requested media type to the specification’s `HttpHeaders`. These are per-request values, not changes to the shared client.

`retrieve()` returns a `RestClient.ResponseSpec`. When `body(...)` resolves it, the implementation requests a `ClientHttpRequest` from the `ClientHttpRequestFactory`. With the factory in this lesson, that request is backed by the JDK HTTP client. If client interceptors are configured, they can participate in request execution. An **interceptor** wraps the outgoing call so it can perform cross-cutting work such as adding a header without putting that work in every lookup method.

The calling thread waits for the result even though the JDK client can perform network work on its own threads. Once a response is available, the calling thread handles its status and reads the success body in this example. It may wait again while body bytes arrive. Whether the caller is a platform thread or a virtual thread changes the cost of waiting, not the warehouse’s capacity to answer or the number of calls your application has started.

### Where Errors and JSON Take Different Paths

With `retrieve()`, Spring applies the first matching status handler, if any, before decoding the success body. It does not run later handlers after a match. If no custom handler takes over, a `404` produces an `HttpClientErrorException`, while a `503` produces an `HttpServerErrorException`. Both extend `RestClientResponseException`. That common type gives the example access to the HTTP status while allowing every status except the contractual `404` to escape unchanged. A failure to perform the exchange is different: there may be no HTTP response status at all.

On a success response, `Content-Type` describes the body the server sent. Spring checks its ordered converter list for a converter that can read that media type into `InventorySnapshot`. The request’s `Accept` header does not override an incorrect response `Content-Type`. If a gateway serves an HTML page with `200 OK`, asking for JSON does not make the page decodable as an inventory record.

The converter uses Jackson to bind the JSON fields to the Java record, and the constructor runs during binding. A null response from `body(...)` is possible when there is no body at all. That is why the client checks both the contents of a decoded record and whether there was a record to check.

### See It Yourself

Put a breakpoint in `DefaultRestClient.DefaultRequestBodyUriSpec.retrieve()` and another in `JdkClientHttpRequestFactory.createRequest(...)`. Trigger `InventoryClient.find("A-17")`. The first breakpoint shows the specification being prepared. Continue to the second and inspect the resolved URI and method: you should see `GET` and the warehouse path with `A-17` expanded. The call stack shows that request creation is part of processing `body(...)`, not part of calling `retrieve()`.

Return `200` with `Content-Type: application/json` and `{"sku":"A-17","available":0}` from a local warehouse stub. A breakpoint in the record constructor shows the values after JSON binding reaches construction. Change the stub to return `404` and repeat. The constructor is not reached; the catch block in `find` receives the status exception instead. This gives you two observations from the same call site without enabling body logging.

**Key points**
- `retrieve()` prepares response handling; `body(...)` triggers the request.
- The request factory selects the transport, and the message converter decodes the response.
- Status handling runs before decoding the success type.
- The caller waits for the response and can also wait while reading its body.

## Make Failure Visible Under Load

A blocking call holds up its caller for as long as the call takes. When the warehouse slows down, more checkout requests overlap while waiting for it. Depending on the server setup, that can consume request threads or leave many suspended virtual threads. Either way, the calls still occupy resources such as connections and memory. If checkout keeps admitting work faster than it completes, a local wait can become a checkout-wide backlog.

```mermaid
flowchart LR
    A["Warehouse slows"] --> B["Lookups take longer"]
    B --> C["More lookups overlap"]
    C --> D["Resources fill"]
    D --> E["Checkout queues or rejects"]
    C --> F["Limit in-flight lookups"]
    F --> G["Reject excess work early"]
```

1. **Warehouse slows**, so **Lookups take longer** before they return, fail, or time out.
2. **Lookups take longer**, so **More lookups overlap** at the same arrival rate.
3. As **More lookups overlap**, **Resources fill**: calls continue to occupy connections, memory, and capacity at both services.
4. When **Resources fill**, **Checkout queues or rejects** work, depending on its limits. Queueing can increase latency even for requests that would otherwise succeed.
5. To control **More lookups overlap**, you can **Limit in-flight lookups** per checkout instance.
6. When you **Limit in-flight lookups**, you can **Reject excess work early** instead of letting every incoming request add another wait. The limit reduces pressure; it does not make the warehouse faster.

An **in-flight lookup** is a call that has started but not finished. A cap on in-flight calls and a timeout solve different problems. The cap controls how much work one checkout instance can send at once. The timeout stops a particular wait where the transport applies it. Neither gives you a reason to retry everything that fails. Retrying while the warehouse is overloaded sends it more work when it has the least capacity to do it.

The first production pitfall is false success. This implementation compiles, but checkout cannot distinguish the warehouse being unavailable from the SKU being unknown:

```java
package com.example.checkout;

import java.util.Optional;

import org.springframework.web.client.RestClientException;

public final class FailureHidingInventoryLookup {

    private final InventoryClient inventory;

    public FailureHidingInventoryLookup(InventoryClient inventory) {
        this.inventory = inventory;
    }

    public Optional<InventorySnapshot> find(String sku) {
        try {
            return inventory.find(sku);
        }
        catch (RestClientException failure) {
            return Optional.empty(); // Wrong: an outage now looks like an unknown SKU.
        }
    }
}
```

The correct version is `InventoryClient.find`: it turns only the agreed `404` into absence and lets other failures reach the caller. If product requirements allow degraded checkout, choose that behavior explicitly where the business decision is made. For example, a page can say “availability could not be checked.” It should not silently report “out of stock.”

The second pitfall is treating user input as part of a URI string. A value containing `?` can introduce a query; a value containing `#` can start a fragment, which is not sent as part of the HTTP request. With string concatenation, what looks like a SKU in application code may not arrive as that SKU.

```java
package com.example.checkout;

import org.springframework.http.MediaType;
import org.springframework.web.client.RestClient;

public final class UnsafeInventoryLookup {

    private final RestClient client;

    public UnsafeInventoryLookup(RestClient client) {
        this.client = client;
    }

    public InventorySnapshot find(String sku) {
        return client.get()
                .uri("/v1/inventory/" + sku) // Wrong: SKU text can change URI structure.
                .accept(MediaType.APPLICATION_JSON)
                .retrieve()
                .body(InventorySnapshot.class);
    }
}
```

Compare that line with `.uri("/v1/inventory/{sku}", sku)` in `InventoryClient`. With the default URI builder, the placeholder value is encoded as data rather than interpreted as template syntax. That is not a substitute for input validation. If the warehouse’s SKU contract disallows slashes, reject them rather than assuming every gateway or server will accept an encoded slash. And keep the destination fixed: never let a caller give this client a full URL to fetch.

For production visibility, record lookup duration and distinguish outcomes such as success, unknown SKU, server error, and transport failure. Use the route template, not the expanded path, as a metric label: a label should describe a small, stable set of values rather than create a separate time series for every SKU. Log the dependency, route, status when available, and request correlation information when needed. Do not routinely log authorization headers or whole bodies to diagnose a slow call.

**Key points**
- Slow responses increase the number of overlapping calls even when traffic does not grow.
- Timeouts and concurrency limits protect different resources.
- Keep failures visible, and treat URI variables as data.
- Measure the route and outcome without creating a metric series for every SKU.

## What RestClient Is NOT

The choice of API depends on what you need to own. A straightforward lookup wants a decoded value. A protocol with unusual status or header semantics may need direct response access. A caller that cannot block needs a different execution model.

```mermaid
flowchart TD
    A["Outbound HTTP call"] --> B["Can the caller block"]
    B -->|Yes| C["RestClient"]
    B -->|No| D["Nonblocking client"]
    C --> E["Standard status and body handling"]
    C --> F["Direct response handling"]
    E --> G["retrieve"]
    F --> H["exchange"]
```

1. Start with the **Outbound HTTP call** and ask **Can the caller block** while the service answers.
2. On **Yes**, **RestClient** fits a synchronous caller that needs the result before continuing.
3. On **No**, choose a **Nonblocking client** so the caller need not wait on the thread that initiated the request.
4. With **RestClient**, choose **Standard status and body handling** for a call such as the warehouse lookup.
5. Choose **Direct response handling** instead when the application needs to inspect and interpret the raw response itself.
6. **Standard status and body handling** leads to **retrieve**, which applies status handlers and can decode the response.
7. **Direct response handling** leads to **exchange**, where your callback owns status and body handling.

### Not a Nonblocking Client

The method chain describes how to make a request; it does not schedule it to finish later. `body(...)` returns a Java value, not a promise of a future result. Use `RestClient` where that synchronous contract is an asset. If you are on an **event loop**, a thread that runs short callbacks for many concurrent operations, blocking it for warehouse I/O delays unrelated callbacks. Spring’s `WebClient` is a better fit when you need nonblocking HTTP within that execution model.

### Not a Resilience Policy

A timeout bounds a particular wait. A **retry** makes another attempt after a failure, and a **fallback** chooses an alternative when the main call cannot produce an answer. `RestClient` does not infer which outcomes your application should retry or which alternative is acceptable. Even for a read-only `GET`, an extra attempt consumes warehouse capacity and may arrive too late to help checkout. Keep retry and fallback decisions separate from the basic client method so they can be evaluated against the caller’s time budget and the downstream service’s capacity.

### Not a Reason to Handle Every Response Manually

Use `retrieve()` when normal status processing and Java body conversion fit your contract. If you only need the headers alongside the decoded body, `retrieve().toEntity(InventorySnapshot.class)` keeps that same processing and returns a `ResponseEntity`. Use `exchange(...)` when your handling needs the response itself. The status handlers used by `retrieve()` are not applied to an `exchange(...)` callback.

For example, another warehouse endpoint may use `HEAD` to return metadata without a response body. Here the contract says that only `200` includes a usable `ETag`, a server-provided identifier for a version of the representation. The callback treats an unknown SKU separately and handles unexpected statuses itself.

```java
package com.example.checkout;

import java.util.Optional;

import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;

public final class InventoryMetadataClient {

    private final RestClient client;

    public InventoryMetadataClient(RestClient client) {
        this.client = client;
    }

    public Optional<String> findVersionTag(String sku) {
        return client.head()
                .uri("/v1/inventory/{sku}", sku)
                .exchange((request, response) -> {
                    int status = response.getStatusCode().value();
                    if (status == 404) {
                        return Optional.empty();
                    }
                    if (status != 200) {
                        throw new RestClientException(
                                "Unexpected warehouse HEAD status: " + status);
                    }
                    String tag = response.getHeaders().getETag();
                    if (tag == null) {
                        throw new RestClientException("Warehouse omitted ETag");
                    }
                    return Optional.of(tag);
                });
    }
}
```

This example exposes the cost of direct handling: the callback must account for the unexpected status and missing header, and it no longer gets Spring’s standard status exceptions for free. If that extra control does not buy you anything, use `retrieve()`.

**Key points**
- A chained API can still block the calling thread.
- A configured HTTP client is not a retry or fallback policy.
- Prefer `retrieve()` unless the response contract requires direct control with `exchange(...)`.

## Putting It All Together

Prove the boundary before depending on it. Start with a test for `200` with zero stock, then `404`, `503`, and a malformed `200` body. The meaningful checks are that zero stays a successful quantity, absence stays absence, and a failed call never turns into either. Use a SKU with a space to check path encoding if the warehouse contract permits it. Separately, use a local HTTP stub to exercise the real transport with delayed headers and a stalled body. A test that replaces the request factory can establish how your Java code maps statuses; it cannot establish how the real JDK request factory times out.

At the call site, checkout owns the decision to proceed. Inventory owns the interpretation of the warehouse response. Here the checkout policy is intentionally small: if the SKU is known, compare the available quantity with the requested quantity. If the lookup fails, let that failure reach the caller rather than treating it as a stock decision.

```mermaid
flowchart TD
    A["Checkout asks for stock"] --> B["InventoryClient looks up SKU"]
    B --> C["Known SKU"]
    B --> D["Unknown SKU"]
    B --> E["Lookup failed"]
    C --> F["Compare with units ordered"]
    D --> G["Return unknown SKU decision"]
    E --> H["Propagate dependency failure"]
```

1. **Checkout asks for stock** and supplies the SKU it wants to check.
2. **InventoryClient looks up SKU** through the shared warehouse client and interprets the HTTP result.
3. For a **Known SKU**, checkout can **Compare with units ordered** and decide whether the reported quantity is sufficient.
4. For an **Unknown SKU**, checkout can **Return unknown SKU decision** without inventing a quantity.
5. When the **Lookup failed**, checkout should **Propagate dependency failure** here so the calling layer can report that availability could not be checked.

```java
package com.example.checkout;

import org.springframework.stereotype.Service;

@Service
public class CheckoutStockCheck {

    public enum Decision {
        ENOUGH_STOCK,
        INSUFFICIENT_STOCK,
        UNKNOWN_SKU
    }

    private final InventoryClient inventory;

    public CheckoutStockCheck(InventoryClient inventory) {
        this.inventory = inventory;
    }

    public Decision check(String sku, int unitsOrdered) {
        if (unitsOrdered <= 0) {
            throw new IllegalArgumentException("Units ordered must be positive");
        }

        return inventory.find(sku)
                .map(snapshot -> snapshot.available() >= unitsOrdered
                        ? Decision.ENOUGH_STOCK
                        : Decision.INSUFFICIENT_STOCK)
                .orElse(Decision.UNKNOWN_SKU);
    }
}
```

For two units of `A-17`, a successful response reporting zero yields `INSUFFICIENT_STOCK`. A `404` yields `UNKNOWN_SKU`. A `503` yields neither: the method fails and the calling layer can represent that failure honestly. And even `ENOUGH_STOCK` is only a statement about what the warehouse reported at lookup time. A read is not a reservation; another checkout may claim those units before you do.

**Key points**
- Test zero stock, unknown stock, and dependency failure as distinct outcomes.
- Test timeout behavior through the transport you actually deploy.
- Keep HTTP interpretation in `InventoryClient` and the purchase decision in checkout.
- A successful availability lookup does not reserve inventory.
