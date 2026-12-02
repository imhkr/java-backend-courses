# HTTP Clients: RestClient and HTTP Interfaces

Checkout asks Inventory how many units of `SKU-42` are available. The first implementation builds a URL inside the checkout controller, sends a `GET`, and returns “not found” whenever the call throws. It works against a healthy development server.

Then Inventory slows down. Checkout reports that popular products do not exist, even though Inventory never answered the question. The same code that knows what to do with seven available units is also deciding what a network timeout means.

The fix starts with the contract between the two services. Inventory returns a stock document for a known SKU, `404` for an unknown SKU, and a different outcome when it cannot answer. Checkout should preserve those differences before deciding what to tell its own caller.

Spring gives you two ways to write the call. With `RestClient`, you spell out the request where you make it. With an annotated Java interface, you declare a repeatable request once and let Spring build the implementation. Both can use the same transport, timeouts, and JSON conversion.

**`RestClient` is Spring’s synchronous API for making HTTP requests, and an HTTP interface declares those requests as annotated Java methods that Spring can implement using `RestClient`.**

## One Contract, Two Client APIs

Start with what crosses the network. Checkout sends `GET /v1/stock/SKU-42` and asks for JSON. Inventory returns `200 OK` with a stock document, or `404 Not Found` if that SKU is unknown. A SKU is a product identifier. A known SKU with zero units is still a known SKU, so its response is `200` with `available` set to `0`.

A *synchronous* call does not return control to your code until it has a result or throws. That makes it straightforward to read stock and make a decision on the next line. It also means slow Inventory responses extend Checkout’s own request time. An interface changes how you write the call, not that timing relationship.

```mermaid
flowchart TD
    Checkout["Checkout needs stock"] --> Direct["Write a RestClient call"]
    Checkout --> Interface["Call an HTTP interface method"]
    Interface --> Proxy["Spring proxy translates the call"]
    Direct --> Client["RestClient executes the request"]
    Proxy --> Client
    Client --> Inventory["Inventory service"]
```
1. **Checkout needs stock** and chooses one of two ways to express the same outgoing request. It does not take both paths for one lookup.
2. **Write a RestClient call** means naming the method, URI, and expected response in ordinary Java code. That code hands the request directly to **RestClient executes the request**.
3. **Call an HTTP interface method** means invoking a Java method such as `getStock`. **Spring proxy translates the call**: the proxy is the generated object that implements the interface and turns the method and its arguments into an HTTP request. It hands that request to **RestClient executes the request**.
4. **RestClient executes the request** through its configured HTTP transport, the component responsible for sending and receiving bytes. The **Inventory service** receives the same protocol-level request whichever path Checkout chose.

Use the direct API when the request itself is part of the logic you need to read: for example, different branches send different headers, or the caller must inspect a response before deciding how to read it. Use an interface when you have a stable set of remote operations. A method named `getStock` is easier to find and reuse than several copies of the same URI and header setup.

Neither API should decide that a failed lookup means zero stock. Keep that decision in a small Checkout component that interprets Inventory’s contract. The interface can describe how to make the call without knowing what Checkout does with the answer.

**Key points**
- Write down what a remote success, absence, and failure mean before choosing a client API.
- Use `RestClient` directly for local request-building logic and an HTTP interface for repeatable operations.
- Both styles can share the same client configuration and wait synchronously for a result.

## Build the Inventory Client

This example uses a Maven project with the Spring Boot `4.2.0` parent, `java.version` set to `25`, and the Spring Boot Maven plugin. Use `spring-boot-starter-restclient` for the outbound client, `spring-boot-starter-webmvc` for the inbound Checkout endpoint, and `spring-boot-starter-test` with test scope. Put the following configuration in `src/main/resources/application.yml`. Checkout runs locally on port `8080`; Inventory is a separate service on port `8081`.

```yaml
inventory:
  base-url: "${INVENTORY_BASE_URL:http://localhost:8081}"
```

The base URL names the upstream service. The endpoint path belongs in the client declaration. This separation lets you point the same code at a local stub or a deployed Inventory instance without letting the caller choose the destination.

The response type is a Java record. `available` is an `Integer` so the constructor can reject a missing quantity instead of accepting it as a valid zero. The constructor also rejects a negative quantity or a missing identifier. These checks apply to the object after JSON conversion, not to the HTTP status.

```java
package com.example.checkout;

public record InventorySnapshot(String sku, Integer available) {
    public InventorySnapshot {
        if (sku == null || sku.isBlank()) {
            throw new IllegalArgumentException("sku must not be blank");
        }
        if (available == null || available < 0) {
            throw new IllegalArgumentException("available must be non-negative");
        }
    }
}
```

The interface declares `GET`, the path template, and the media type Checkout can read. A *path template* is a URI path containing a named placeholder. `@PathVariable("sku")` binds the method argument to that placeholder. Give the binding an explicit name so it does not depend on Java parameter-name metadata.

```java
package com.example.checkout;

import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.service.annotation.GetExchange;

public interface InventoryHttpApi {
    @GetExchange(value = "/v1/stock/{sku}", accept = MediaType.APPLICATION_JSON_VALUE)
    InventorySnapshot getStock(@PathVariable("sku") String sku);
}
```

Bind that interface to a client. Spring Boot supplies a configured `RestClient.Builder`; the example sets an Inventory-specific base URL and request factory before building it. A *request factory* creates the transport-specific request object for a URI and HTTP method. Here the factory uses one JDK `HttpClient` for the lifetime of the Inventory client.

```java
package com.example.checkout;

import java.net.http.HttpClient;
import java.time.Duration;

import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.support.RestClientAdapter;
import org.springframework.web.service.invoker.HttpServiceProxyFactory;

@Configuration(proxyBeanMethods = false)
public class InventoryHttpConfiguration {
    @Bean
    RestClient inventoryRestClient(
            RestClient.Builder builder,
            @Value("${inventory.base-url}") String baseUrl) {
        var transport = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(250))
                .build();

        var requests = new JdkClientHttpRequestFactory(transport);
        requests.setReadTimeout(Duration.ofMillis(500));

        return builder.baseUrl(baseUrl).requestFactory(requests).build();
    }

    @Bean
    InventoryHttpApi inventoryHttpApi(
            @Qualifier("inventoryRestClient") RestClient client) {
        return bind(client);
    }

    static InventoryHttpApi bind(RestClient client) {
        return HttpServiceProxyFactory.builderFor(RestClientAdapter.create(client))
                .build()
                .createClient(InventoryHttpApi.class);
    }
}
```

```mermaid
flowchart LR
    Config["Inventory base URL"] --> Beans["InventoryHttpConfiguration"]
    Beans --> Client["Inventory RestClient"]
    Client --> Adapter["RestClientAdapter"]
    Adapter --> Proxy["InventoryHttpApi proxy"]
```
1. **Inventory base URL** supplies the destination to **InventoryHttpConfiguration**, which also chooses the transport and its timeout settings.
2. **InventoryHttpConfiguration** builds **Inventory RestClient**. The built client is reusable; neither the builder nor the JDK transport needs to be created for each SKU.
3. **Inventory RestClient** is passed to **RestClientAdapter**, which implements the operations the interface machinery needs by calling `RestClient`.
4. **RestClientAdapter** is used by the proxy factory to create the **InventoryHttpApi proxy**. Checkout can inject that proxy by interface type. None of these steps sends a request to Inventory.

For comparison, `InventoryRequests` writes the same `GET` by hand. `retrieve()` gives you a response specification, which describes how to handle the response. Calling `body(...)` executes the request and asks Spring to convert the body. The second method uses `exchange(...)`, an alternative that gives the callback the response directly.

```java
package com.example.checkout;

import org.springframework.http.HttpStatusCode;
import org.springframework.http.MediaType;
import org.springframework.web.client.RestClient;

public final class InventoryRequests {
    private final RestClient client;

    public InventoryRequests(RestClient client) {
        this.client = client;
    }

    public InventorySnapshot getStock(String sku) {
        return client.get()
                .uri("/v1/stock/{sku}", sku)
                .accept(MediaType.APPLICATION_JSON)
                .retrieve()
                .body(InventorySnapshot.class);
    }

    public HttpStatusCode inspectStatus(String sku) {
        return client.get()
                .uri("/v1/stock/{sku}", sku)
                .accept(MediaType.APPLICATION_JSON)
                .exchange((request, response) -> response.getStatusCode());
    }
}
```

Use `inspectStatus` as a separate diagnostic call, not as a preflight for `getStock`. Running both would send two requests and the answers could differ. `exchange(...)` does not apply the status handlers used by `retrieve()`; its callback must do any status checking it needs. In this example, returning the status is the whole job. The default `exchange(...)` overload closes the response after the callback, so do not return its body stream for later reading.

**Key points**
- Create a reusable client with explicit transport settings for the upstream.
- Use URI templates for caller-supplied path values; keep the destination in configuration.
- Use `retrieve()` for normal decoding and status handling; with `exchange(...)`, you own the response handling.

## Under the Hood

### What Spring builds at startup

During application startup, Spring invokes the `@Bean` methods in `InventoryHttpConfiguration`. `DefaultRestClientBuilder` builds a `DefaultRestClient` with the configured URI handling, message converters, and request factory. A *message converter* reads or writes an HTTP body as a Java value. The builder and bean methods do not connect to Inventory to verify that the URL or route works.

`HttpServiceProxyFactory.createClient` finds the HTTP exchange methods declared by `InventoryHttpApi`. It prepares an `HttpServiceMethod` for each one, including how to build the request and how to handle the method’s declared return type. The invocation machinery keeps a lookup from Java `Method` objects to these prepared handlers. Spring uses `ProxyFactory` to create the interface proxy. Preparing this mapping once lets a stock lookup dispatch to an existing handler rather than rescan annotations every time.

### What happens on the caller’s thread

```mermaid
sequenceDiagram
    participant Checkout as Checkout
    participant Proxy as Proxy
    participant Client as RestClient
    participant JDK as JDK HTTP
    participant Inventory as Inventory
    Checkout->>Proxy: getStock for SKU-42
    Proxy->>Client: GET template and body type
    Client->>JDK: Execute expanded request
    JDK->>Inventory: GET /v1/stock/SKU-42
    Inventory-->>JDK: 200 and stock JSON
    JDK-->>Client: Status headers and body
    Client-->>Proxy: InventorySnapshot
    Proxy-->>Checkout: InventorySnapshot
```
1. **Checkout** invokes `getStock("SKU-42")` on **Proxy**. The proxy finds the prepared `HttpServiceMethod` for the invoked Java method.
2. **Proxy** resolves the arguments for this invocation. `PathVariableArgumentResolver` contributes the SKU under the name `sku`. The handler assembles per-call `HttpRequestValues`, including the method, path template, variable values, and headers. `RestClientAdapter` passes them to **RestClient** and requests a body of the declared type.
3. **RestClient** expands the URI template against the configured base URL. When the adapter asks for the body through `retrieve().body(...)`, the client gets a `ClientHttpRequest` from `JdkClientHttpRequestFactory` and executes it through **JDK HTTP**.
4. **JDK HTTP** sends `GET /v1/stock/SKU-42` to **Inventory**. The JDK client manages the network work and can reuse an eligible existing connection. Checkout’s call still waits; it did not receive a future or schedule a separate application task.
5. **Inventory** sends `200` and the stock JSON back to **JDK HTTP**. Inventory’s response headers include the media type so the client knows how to interpret the body.
6. **JDK HTTP** makes the status, headers, and body available to **RestClient** through a `ClientHttpResponse`. `RestClient` checks the response status before decoding a success body. For `200` with `application/json`, it selects the JSON message converter.
7. **RestClient** decodes the body into `InventorySnapshot` on the calling thread and closes the response as it completes this call. The decoded record goes back to **Proxy**; it does not hold a socket or an open response stream.
8. **Proxy** returns `InventorySnapshot` to **Checkout**. Checkout can now use the quantity, but it has been waiting for the remote result throughout this call.

If Inventory returns `404`, the request follows the same route up to response handling. The default `retrieve()` handlers treat `4xx` and `5xx` statuses as errors. A `404` produces `HttpClientErrorException.NotFound`, so no `InventorySnapshot` is decoded from that error body. A `503` produces an `HttpServerErrorException` subtype. A transport I/O failure can instead produce `ResourceAccessException` without any upstream HTTP status.

The direct client skips the proxy lookup and argument resolution. Once its `body(...)` call executes, it uses the same URI expansion, transport, status handling, and message conversion. That is why an interface is not a second networking library and why switching styles does not, by itself, fix a slow call.

### See It Yourself

Set breakpoints in `HttpServiceMethod.invoke`, `RestClientAdapter.exchangeForBody`, and `JdkClientHttpRequestFactory.createRequest`. Start Checkout with a reachable Inventory stub, then request a stock lookup. At the first breakpoint, inspect the argument `SKU-42`. At the adapter, inspect the URI template and the expected body type. At the request factory, inspect the expanded URI and `GET` method. Then change the stub from `200` to `404` and watch the same call throw instead of returning a record. The mock-client tests later in the lesson replace the request factory, so use a running stub to hit the JDK factory breakpoint.

**Key points**
- Startup prepares method metadata and the proxy; invocation supplies the per-request values.
- `RestClientAdapter` connects the interface machinery to the same `RestClient` execution path used by direct calls.
- HTTP status handling and JSON decoding are separate steps; an error status does not become a stock document.

## Keep Failure Separate From Absence

The most damaging shortcut is to catch every client exception and return an empty `Optional`. An empty `Optional` is a valid representation of “we found no matching SKU.” It is not a representation of “we could not check.” Once both cases become empty, no caller can recover the distinction.

```java
package com.example.checkout;

import java.util.Optional;

import org.springframework.web.client.RestClientException;

public final class UnsafeInventoryLookup {
    private final InventoryHttpApi api;

    public UnsafeInventoryLookup(InventoryHttpApi api) {
        this.api = api;
    }

    public Optional<InventorySnapshot> find(String sku) {
        try {
            return Optional.ofNullable(api.getStock(sku));
        } catch (RestClientException failure) {
            return Optional.empty(); // Wrong: an outage now means unknown SKU.
        }
    }
}
```

The corrected lookup translates only the `404` documented by this endpoint. It also rejects an empty success body: a `204 No Content` is not an Inventory stock document, and neither is a `200` with an empty body. Other exceptions remain failures and can be handled at the Checkout HTTP boundary.

```java
package com.example.checkout;

import java.util.Optional;

import org.springframework.stereotype.Service;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestClientException;

@Service
public class InventoryLookup {
    private final InventoryHttpApi api;

    public InventoryLookup(InventoryHttpApi api) {
        this.api = api;
    }

    public Optional<InventorySnapshot> find(String sku) {
        try {
            var snapshot = api.getStock(sku);
            if (snapshot == null) {
                throw new RestClientException("Inventory returned an empty stock response");
            }
            return Optional.of(snapshot);
        } catch (HttpClientErrorException.NotFound missing) {
            return Optional.empty(); // Right: only this endpoint's 404 means unknown.
        }
    }
}
```

```mermaid
flowchart TD
    Lookup["InventoryLookup calls Inventory"] --> Outcome{"Remote outcome"}
    Outcome -->|"Decoded stock document"| Found["Present stock"]
    Outcome -->|"Contractual 404"| Missing["Unknown SKU"]
    Outcome -->|"Empty body or exception other than 404"| Failure["Upstream failure"]
```
1. **InventoryLookup calls Inventory** and classifies the **Remote outcome** instead of flattening all results into one return value.
2. A **Decoded stock document** becomes **Present stock**, including when the available quantity is zero.
3. A **Contractual 404** becomes **Unknown SKU**. The lookup returns `Optional.empty()` only on this branch.
4. An **Empty body or exception other than 404** becomes **Upstream failure**. An empty body triggers an exception; an existing exception, such as a failed connection or invalid JSON, propagates.

A `404` is only useful as a business result if you know what produced it. A reverse proxy can return the same code for an unknown route. If your upstream can return both kinds of `404`, require an error body with a distinct code such as `SKU_NOT_FOUND`, and check it before translating the status. Otherwise a bad deployment can look like a catalog full of missing products.

The timeout settings address a different failure. The `250 ms` connection timeout applies when the JDK client needs to establish a new connection; a reused connection does not repeat that step. The `500 ms` read setting applies to the configured request factory. Do not promise callers a `750 ms` Checkout deadline based on those two numbers. Time can also go into waiting to start work, converting a body, or executing more code after the lookup. Measure the elapsed time from Checkout’s point of view and test the selected transport with both slow headers and a slow body.

Latency becomes a capacity problem before it becomes a clean error. If Checkout starts 200 lookups per second and each keeps a call outstanding for half a second, that is about 100 concurrent lookups at a steady rate, before adding retries or queueing. Reusing the client avoids rebuilding its connection machinery, but it does not cap the number of calls Checkout can start. If Inventory cannot sustain the concurrency, bound how much work Checkout starts or queues. Extra retries during saturation can keep Inventory busy with old work while new requests are already waiting.

Record the duration and outcome of the outbound operation separately from Checkout’s response. Use a stable operation name such as `inventory.getStock`, not the SKU or expanded URL as a metric label: every distinct label value creates another time series. Keep request bodies, authorization headers, and raw upstream error bodies out of routine logs.

**Key points**
- Translate only errors the upstream contract identifies as business outcomes.
- A transport timeout is not a whole-request deadline or a concurrency limit.
- Measure outbound latency and outcomes without creating a time series per SKU.

## What an HTTP Interface Is NOT

```mermaid
flowchart TD
    Client["HTTP interface"] --> Contract["Declares a remote call"]
    Client --> Execution["Uses the chosen client runtime"]
    Client --> Policy["Reports a result or failure"]
```
1. **HTTP interface** **Declares a remote call**. Its annotations describe the outgoing method and path, not what the deployed server actually accepts.
2. **HTTP interface** **Uses the chosen client runtime**. With `RestClientAdapter`, the call waits synchronously for the result.
3. **HTTP interface** **Reports a result or failure**. It does not decide whether Checkout should retry, return an error, or use another data source.

### Not a server or a compatibility check

`@GetExchange` on this client interface does not deploy an Inventory endpoint. The Java compiler checks your method declaration and call sites, but it cannot check a remote deployment. If Inventory starts returning `quantity` instead of `available`, the interface still compiles. The record constructor rejects the missing quantity only when a response is decoded. Keep a representative response in a client test, and verify compatibility with the actual provider when the services release independently.

### Not a non-blocking API

The short `api.getStock(sku)` syntax does not make waiting cheaper. Its caller still waits for connection work, the response, and decoding. If you need to compose many concurrent I/O operations without blocking the caller, select a client and execution model that support that requirement. Do not introduce a different model merely to shorten a single outbound call.

### Not a reliability policy

A typed client cannot tell whether repeating a request is useful or safe. This read-only stock lookup might be eligible for a retry after some failures, but retrying a `404` cannot correct a wrong SKU. Retrying every `503` immediately can worsen overload. For a write operation, a lost response does not prove the server failed to apply the write. Decide how to handle repeats using the operation’s contract and the time left in the caller’s request.

**Key points**
- A Java signature is not proof that the deployed service implements the same contract.
- The adapter determines how execution waits; an interface does not make a call non-blocking.
- Retry and fallback decisions belong in an explicit policy, not in the method declaration.

## Putting It All Together

Checkout’s HTTP endpoint now has three outcomes. It returns a stock document for a known SKU, `404` for an unknown SKU, and `502 Bad Gateway` when it cannot obtain a usable answer from Inventory. `502` is the sample’s public policy for upstream client failures; it deliberately does not claim that every network failure was a timeout.

```java
package com.example.checkout;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClientException;

@RestController
@RequestMapping("/checkout/inventory")
public class CheckoutInventoryController {
    private final InventoryLookup inventory;

    public CheckoutInventoryController(InventoryLookup inventory) {
        this.inventory = inventory;
    }

    @GetMapping("/{sku}")
    public ResponseEntity<InventorySnapshot> getStock(@PathVariable("sku") String sku) {
        try {
            return ResponseEntity.of(inventory.find(sku));
        } catch (RestClientException failure) {
            return ResponseEntity.status(HttpStatus.BAD_GATEWAY).build();
        }
    }
}
```

The application entry point puts the configuration, lookup, and controller in the same component scan.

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

Verify the request declaration and the failure mapping first. `MockRestServiceServer` binds to the builder before you build the client. It supplies a replacement request factory that checks the request and returns a prepared response, so the test runs the real interface proxy and response handling without starting a network server.

```java
package com.example.checkout;

import java.util.Optional;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.HttpServerErrorException;
import org.springframework.web.client.RestClient;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.header;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.method;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.requestTo;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withStatus;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;

class InventoryLookupTest {
    private static final String STOCK_URL = "http://inventory.test/v1/stock/SKU-42";

    private MockRestServiceServer server;
    private InventoryLookup lookup;

    @BeforeEach
    void setUp() {
        var builder = RestClient.builder().baseUrl("http://inventory.test");
        server = MockRestServiceServer.bindTo(builder).build();
        lookup = new InventoryLookup(InventoryHttpConfiguration.bind(builder.build()));
    }

    @AfterEach
    void verifyRequests() {
        server.verify();
    }

    @Test
    void sendsExpectedRequestAndDecodesZeroStock() {
        server.expect(requestTo(STOCK_URL))
                .andExpect(method(HttpMethod.GET))
                .andExpect(header(HttpHeaders.ACCEPT, MediaType.APPLICATION_JSON_VALUE))
                .andRespond(withSuccess(
                        """
                        {"sku":"SKU-42","available":0}
                        """,
                        MediaType.APPLICATION_JSON));

        assertEquals(Optional.of(new InventorySnapshot("SKU-42", 0)), lookup.find("SKU-42"));
    }

    @Test
    void mapsNotFoundToAbsence() {
        server.expect(requestTo(STOCK_URL)).andRespond(withStatus(HttpStatus.NOT_FOUND));

        assertEquals(Optional.empty(), lookup.find("SKU-42"));
    }

    @Test
    void doesNotMapAnOutageToAbsence() {
        server.expect(requestTo(STOCK_URL))
                .andRespond(withStatus(HttpStatus.SERVICE_UNAVAILABLE));

        assertThrows(HttpServerErrorException.ServiceUnavailable.class,
                () -> lookup.find("SKU-42"));
    }
}
```

```mermaid
flowchart LR
    Mock["Mock client test"] --> Contract["Request and response mapping"]
    Stub["Running Inventory stub"] --> Timing["Transport and timeout behavior"]
    Curl["Call the Checkout endpoint"] --> Public["Public status and body"]
```
1. **Mock client test** checks **Request and response mapping**: the proxy sends the expected URI, method, and header; zero stock stays present; `404` and `503` take different paths.
2. **Running Inventory stub** checks **Transport and timeout behavior**: use a real server that can delay headers or the body, so the test exercises the JDK request factory instead of replacing it.
3. **Call the Checkout endpoint** checks **Public status and body**: confirm the status Checkout exposes, not just the exception its client throws.

Run `mvn test` for the client tests. With a local Inventory stub listening on port `8081`, run `mvn spring-boot:run` and make the inbound request from another terminal:

```bash
curl -i http://localhost:8080/checkout/inventory/SKU-42
```

Configure the stub to return `200` with `Content-Type: application/json` and `{"sku":"SKU-42","available":0}` for `/v1/stock/SKU-42`; Checkout should return `200` with zero stock. Change the stub’s response to `404`, then to `503`; the same Checkout request should return `404`, then `502`. That last comparison checks that an upstream 503 does not look like a missing SKU. If a gateway can also return 404, add a regression test and require the documented Inventory error code before treating a 404 as absence.

**Key points**
- Use a mock request factory to test the proxy and how your code interprets responses.
- Use a live stub to test actual network waits and the status your own callers receive.
- Preserve the difference between zero stock, unknown stock, and an unavailable upstream.
