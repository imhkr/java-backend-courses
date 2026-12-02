# Declarative HTTP Interfaces

At checkout, `checkout-service` asks `inventory-service` whether SKU `BK-42` has three units available in the `east` warehouse. The first implementation builds the URL, sends a GET request, and converts the response to a Java value. It works, so two more callers copy it.

A month later, inventory changes the query parameter from `region` to `warehouse`. One caller gets updated; another keeps sending `region`. Inventory defaults to a different warehouse when the parameter is absent, so checkout gets a successful response with the wrong stock count. Nothing in the HTTP status tells you that the answer came from the wrong place.

The team moves the request description into one Java interface. Its method declares the path, the query parameter, and the response type. A separate configuration chooses the inventory host and sets timeouts, so moving from a local server to production doesn't change the interface.

Checkout calls that interface through a small gateway, an application class that translates inventory-specific results into decisions checkout can use. A missing stock record becomes an explicit result; a slow or broken inventory service remains a failure rather than turning into “out of stock.”

**A declarative HTTP interface is a Java interface whose annotated methods describe HTTP requests that Spring sends when you invoke them.**

## Put the Request in One Place

A remote API contract is the agreement between caller and server: the HTTP method, path, parameters, headers, and meaning of the response. For this lesson, inventory agrees to return a stock count for one SKU and warehouse. A count of zero means the record exists but has no available units. A `404 Not Found` means the stock record itself does not exist. That distinction belongs to this particular API; not every `404` has that meaning.

Here is the server's successful response for `GET /v1/stock/BK-42?warehouse=east`:

```json
{
  "sku": "BK-42",
  "available": 7
}
```

The request has two inputs. `BK-42` is a path variable, a value that fills a placeholder in the URL path. `east` is a query parameter, a named value after the `?`. The method returns a Java record, a fixed set of named values, that represents the JSON response.

```java
package com.example.checkout;

public record StockResponse(String sku, int available) {
}
```

```java
package com.example.checkout;

import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.service.annotation.GetExchange;
import org.springframework.web.service.annotation.HttpExchange;

@HttpExchange(url = "/v1/stock", accept = "application/json")
public interface InventoryHttp {

    @GetExchange("/{sku}") // GET relative to the interface URL
    StockResponse getStock(
            @PathVariable("sku") String sku,
            @RequestParam("warehouse") String warehouse);
}
```

`@HttpExchange` declares settings shared by the interface. `@GetExchange` selects GET and adds the method's part of the path. The `Accept` header tells inventory what response format checkout wants. It does not say anything about a request body; this GET has none. The two parameter annotations name the wire fields explicitly, so changing a Java parameter name alone can't change the remote request.

```mermaid
flowchart LR
    Call["getStock call"] --> Contract["InventoryHttp contract"]
    Contract --> Request["GET stock request"]
    Request --> Inventory["Inventory service"]
    Inventory --> Json["JSON stock response"]
    Json --> Stock["StockResponse"]
```

1. The `getStock call` supplies `BK-42` and `east` as ordinary Java arguments.
2. The `InventoryHttp contract` declares which argument fills the path and which becomes the `warehouse` query parameter.
3. The `GET stock request` carries the resulting URL and an `Accept: application/json` header.
4. The `Inventory service` receives the request and looks up that SKU in that warehouse.
5. The `JSON stock response` carries the remote stock count on success.
6. Spring converts that response into `StockResponse`, the value the caller receives.

This change is useful because several callers need the same request. It does not make the server obey the interface. If inventory renames `available` or changes the meaning of a `404`, the checkout application can still compile. You need a test that inspects the outgoing request and another check that the real provider still honors its contract.

Use an interface when you can name a stable set of operations. For a one-off call or an integration whose URLs and response formats are discovered at runtime, a direct `RestClient` call can be clearer: the reader sees the request construction and the conditional logic together. Don't introduce a method per URL just to hide a line of code.

**Key points**
- `InventoryHttp` describes the wire contract; it does not choose the host or decide what checkout should do.
- Explicit argument names keep Java refactors from accidentally renaming HTTP parameters.
- A typed method cannot prove that a separately deployed service still honors the contract.

## Build the Client and Its Boundary

Use `spring-boot-starter-restclient` for the outbound client. This example belongs in a Boot checkout service that already has `spring-boot-starter-webmvc`. With Boot managing dependency versions, add the following to the Maven dependencies:

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-restclient</artifactId>
</dependency>
```

`RestClient` is Spring's synchronous HTTP client: the calling thread waits for the result. A request factory is the component that connects Spring's request API to a concrete HTTP transport. Here, `JdkClientHttpRequestFactory` uses Java's `HttpClient`. Naming it explicitly makes it clear which transport the timeout settings apply to.

```yaml
clients:
  inventory:
    base-url: "${INVENTORY_BASE_URL:http://localhost:8081}"
```

`clients.inventory.base-url` is an application-defined setting, not a Boot setting with an automatic effect. The configuration reads it and sets it on the client. In production, supply `INVENTORY_BASE_URL` explicitly through deployment configuration.

```java
package com.example.checkout;

import java.net.http.HttpClient;
import java.time.Duration;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.support.RestClientAdapter;
import org.springframework.web.service.invoker.HttpServiceProxyFactory;

@Configuration(proxyBeanMethods = false)
public class InventoryClientConfiguration {

    @Bean
    InventoryHttp inventoryHttp(
            RestClient.Builder builder,
            @Value("${clients.inventory.base-url}") String baseUrl) {
        HttpClient transport = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(300))
                .build();

        JdkClientHttpRequestFactory requests = new JdkClientHttpRequestFactory(transport);
        requests.setReadTimeout(Duration.ofMillis(700));

        RestClient client = builder
                .baseUrl(baseUrl)
                .requestFactory(requests)
                .build();

        HttpServiceProxyFactory proxyFactory = HttpServiceProxyFactory
                .builderFor(RestClientAdapter.create(client))
                .build();

        return proxyFactory.createClient(InventoryHttp.class);
    }
}
```

Boot supplies the `RestClient.Builder`. Using it rather than starting from `RestClient.create()` retains customizations applied to that builder unless you override them. This configuration deliberately overrides the request factory. `RestClientAdapter` connects the interface invocation machinery to `RestClient`, and `HttpServiceProxyFactory` creates the proxy: a runtime object that implements `InventoryHttp` and intercepts its method calls. Register it once and reuse it rather than building a transport and proxy for every checkout.

```mermaid
flowchart LR
    Config["InventoryClientConfiguration"] --> Client["RestClient"]
    Client --> Adapter["RestClientAdapter"]
    Adapter --> Factory["HttpServiceProxyFactory"]
    Factory --> Proxy["InventoryHttp proxy"]
    Proxy --> Gateway["InventoryGateway"]
```

1. `InventoryClientConfiguration` reads the base URL and builds the JDK transport with explicit timeout settings.
2. `RestClient` holds that transport configuration and turns a relative path into a request to the inventory host.
3. `RestClientAdapter` presents `RestClient` in the form the HTTP interface machinery expects.
4. `HttpServiceProxyFactory` reads the exchange declarations and creates a client for the interface.
5. The `InventoryHttp proxy` is the object Spring registers as the `InventoryHttp` bean.
6. `InventoryGateway` receives the proxy through its constructor and owns the translation from remote results to checkout results.

The gateway is where checkout chooses how to represent absence. `Optional` represents a value that can be absent: empty means inventory confirmed that no stock record exists, while a present `StockResponse` can have `available == 0`. The example assumes a successful stock response includes a body, so an empty body is a contract violation, not a second spelling of “missing.”

```java
package com.example.checkout;

import java.util.Optional;

import org.springframework.stereotype.Component;
import org.springframework.web.client.HttpClientErrorException;

@Component
public class InventoryGateway {

    private final InventoryHttp inventory;

    public InventoryGateway(InventoryHttp inventory) {
        this.inventory = inventory;
    }

    public Optional<StockResponse> findStock(String sku, String warehouse) {
        try {
            StockResponse response = inventory.getStock(sku, warehouse);
            if (response == null) {
                throw new IllegalStateException("Inventory returned no stock body");
            }
            return Optional.of(response);
        } catch (HttpClientErrorException.NotFound missingStock) {
            return Optional.empty(); // The inventory contract defines this 404 as absence.
        }
    }
}
```

Every `HttpClientErrorException.NotFound` from this call becomes an empty result. That mapping is correct only if every `404` checkout can receive on this call means the stock record is missing. A `401` from expired credentials, a `500` from inventory, or a transport failure is not caught here. That keeps checkout from confidently telling customers that an item is unavailable when the application could not actually check it. If the provider also uses `404` to hide authorization failures or a gateway can return `404` for a missing route, status alone is not enough. Agree on a distinct error representation and check it before translating the result.

**Key points**
- Build and reuse one configured client for this downstream service.
- Keep both the transport choice and timeout settings visible in configuration.
- Translate only what the remote contract makes unambiguous.

## Under the Hood

There are two timelines. During application startup, Spring prepares the mapping from Java methods to HTTP exchanges. During a checkout request, it resolves the arguments, sends the exchange, and reads the response. Starting the application successfully proves that the proxy could be built; it does not prove that inventory is reachable.

### Startup: From Interface to Proxy

When Spring invokes `InventoryClientConfiguration.inventoryHttp`, `HttpServiceProxyFactory.createClient(InventoryHttp.class)` finds interface methods with HTTP exchange annotations, including `@GetExchange`, which is itself annotated with `@HttpExchange`. For an eligible method, the factory creates an `HttpServiceMethod`. That object represents the method's parameter information, request metadata, and response handling. It can be reused because the path template and return type don't change between invocations.

The factory creates a Spring AOP proxy for the interface. AOP, or aspect-oriented programming, is Spring's mechanism for intercepting a method call before it reaches an implementation. Here the proxy uses Java's interface-proxy mechanism; there is no handwritten implementation of `getStock`. The invocation interceptor keeps a lookup from Java `Method` objects to their prepared `HttpServiceMethod` handlers. The lookup lets the interceptor dispatch this method without rediscovering its exchange annotations on every call.

The configured `RestClient` and JDK `HttpClient` also outlive a single invocation. That lets the transport reuse connections when it can. Startup does not send a test request for each annotated method. Bad credentials, a wrong route, and incompatible response JSON can all pass startup and fail the first time the method runs.

### Runtime: From Java Arguments to a Stock Count

```mermaid
sequenceDiagram
    participant G as Gateway
    participant P as Proxy
    participant M as Method
    participant R as RestClient
    participant I as Inventory
    G->>P: getStock BK-42 east
    P->>M: invoke with arguments
    M->>R: Send resolved request
    R->>I: GET stock for east
    I-->>R: 200 with JSON
    R-->>M: Return StockResponse
    M-->>P: Return value
    P-->>G: Return value
```

1. `Gateway` calls `getStock("BK-42", "east")` on the injected `Proxy`. The gateway has not built a URL or selected a transport.
2. `Proxy` looks up the prepared `Method` handler for `getStock` and passes it this call's argument values.
3. `Method` applies the parameter resolvers and sends the assembled request description through the adapter to `RestClient`.
4. `RestClient` expands the URI against the configured base URL and uses the JDK transport to send the GET to `Inventory`.
5. `Inventory` handles the HTTP request and sends a `200` response containing JSON to `RestClient`.
6. `RestClient` reads the JSON and returns a `StockResponse` to `Method`. This return arrow represents the successful path only.
7. `Method` returns that value to `Proxy` without changing it into a checkout-specific result.
8. `Proxy` returns the value to `Gateway`, which checks that the body exists and wraps the record in an `Optional`.

On step 3, `HttpServiceMethod.invoke` creates an `HttpRequestValues.Builder` for this invocation. It starts with the fixed metadata from the declaration: GET, `/v1/stock/{sku}`, and the accepted content type. An `HttpServiceArgumentResolver` knows how to turn a Java parameter into part of an HTTP request. `PathVariableArgumentResolver` records the SKU under `sku`, while `RequestParamArgumentResolver` records the warehouse under `warehouse`. The resulting `HttpRequestValues` holds per-call data; it is not mutable state on the shared proxy.

On step 4, the response handler uses `RestClientAdapter.exchangeForBody` for the `StockResponse` return type. The adapter sets up the request on `RestClient` and asks for the response body. The configured base URL and the request's path and query values produce the destination URL. The JDK request factory delegates network I/O to `HttpClient`. The JDK transport can do I/O on its own threads, but the Spring call here is synchronous: the servlet thread handling checkout cannot finish this operation until it gets a value or an exception.

On step 6, `RestClient` applies its response status handling. With the default handlers, `4xx` and `5xx` statuses result in exceptions rather than successful body conversion. A successful JSON body is read by a Spring HTTP message converter, which translates between HTTP bodies and Java values. With Jackson configured for JSON, the converter reads `sku` and `available` into the record. If the server sends malformed JSON instead, the failure is at response conversion, even though the status was `200`. Neither case arrives at the gateway as a valid stock count.

### See It Yourself

Put breakpoints in `HttpServiceProxyFactory.createClient` and `HttpServiceMethod.invoke`. Start checkout under the debugger and watch the first breakpoint hit as the bean is built. Then run the focused HTTP test in the final section under the debugger, or call inventory through checkout, to see the second breakpoint hit as the method is used. Inspect the argument array, then step through the request-value construction: `BK-42` belongs in the URI variables; `east` belongs in the request parameters. Step into `RestClientAdapter.exchangeForBody` to see where the expected Java body type meets the actual HTTP response.

**Key points**
- Startup prepares the proxy and method handlers; invocation builds request values and performs I/O.
- The method mapping and transport are shared; argument values and request state belong to one call.
- A synchronous proxy call still occupies its caller while the network operation is pending.
- Successful HTTP status and successful body conversion are separate checks.

## Keep Failure Visible Under Load

A remote dependency can become slow without becoming completely unavailable. Suppose the checkout service receives 100 requests per second, each making one inventory call. If those calls spend about 700 milliseconds waiting instead of returning quickly, roughly 70 calls can be waiting at once at that steady rate, before accounting for other checkout work. This is an illustration, not a throughput prediction. Once queues form, some requests can spend most of their time waiting to start.

```mermaid
flowchart TD
    Call["Inventory call"] --> Result["Observed result"]
    Result --> Stock["Valid stock body"]
    Result --> Missing["Contractual 404"]
    Result --> Failure["Dependency failure"]
    Stock --> Known["Known count"]
    Missing --> Absent["Missing record"]
    Failure --> Unknown["Stock unknown"]
```

1. The `Inventory call` attempts one stock lookup with a SKU and warehouse.
2. `Observed result` separates what actually came back from what checkout hoped to learn.
3. A `Valid stock body` yields a `Known count`, including zero if inventory has none.
4. A `Contractual 404` yields a `Missing record`, distinct from a known count of zero.
5. A `Dependency failure`, such as a timeout, `500`, or unreadable response, leaves `Stock unknown`. Checkout does not have evidence for a stock decision.

### Don't Turn Every Failure Into Zero

The wrong implementation looks convenient because it turns `RestClientException` failures into zero. That conflates failed lookups with real stock shortages, and it still throws if a successful response has no body.

```java
package com.example.checkout;

import org.springframework.web.client.RestClientException;

public final class MisleadingInventoryGateway {

    private final InventoryHttp inventory;

    public MisleadingInventoryGateway(InventoryHttp inventory) {
        this.inventory = inventory;
    }

    public int availableUnits(String sku, String warehouse) {
        try {
            return inventory.getStock(sku, warehouse).available();
        } catch (RestClientException failure) {
            return 0; // Wrong: a failed lookup is not a measured stock count.
        }
    }
}
```

`InventoryGateway` preserves the distinction under the assumed API contract: it treats `404` as absence and propagates other failures. At the caller, a missing record and a known count can now be handled separately without catching a timeout by accident:

```java
package com.example.checkout;

public final class StockCheck {

    public enum Decision {
        NO_RECORD, ENOUGH, NOT_ENOUGH
    }

    private final InventoryGateway inventory;

    public StockCheck(InventoryGateway inventory) {
        this.inventory = inventory;
    }

    public Decision check(String sku, String warehouse, int requestedUnits) {
        return inventory.findStock(sku, warehouse)
                .map(stock -> stock.available() >= requestedUnits
                        ? Decision.ENOUGH : Decision.NOT_ENOUGH)
                .orElse(Decision.NO_RECORD); // The gateway assumes any 404 means no record.
    }
}
```

A caller that receives an exception can decide how to report temporary dependency failure. It should not turn that exception into `NOT_ENOUGH`. Also, `ENOUGH` says what inventory reported at the time of the read. It does not reserve stock. Two checkouts can both read seven units and both try to buy five; preventing that race requires an operation on inventory that actually reserves units.

### Set Time Limits Where Waiting Happens

The JDK connection timeout bounds the wait to establish a new connection; it does not apply as a fresh connection budget when an existing connection is reused. The request factory's read timeout configures a separate limit in the chosen transport. Neither setting is a guarantee that the entire checkout request takes at most 700 milliseconds. Queueing before the call and other work in checkout still consume the caller's time budget. Keep those settings below the time you can afford for the dependency, then measure completion time at the application boundary.

Don't add an immediate retry simply because the read is a GET. A retry is another request, at exactly the time when inventory may already be overloaded. It also spends more of the current checkout's time budget. No retry policy is configured by the example, and an exchange annotation does not supply one. Introduce retries only when you know which failures qualify, how many attempts fit, and how the extra traffic affects inventory. A write needs separate guarantees before you can safely repeat it after an ambiguous timeout.

For operations, record the operation name, duration, and outcome: success, expected absence, HTTP failure, or transport failure. Use a stable name such as `inventory.getStock` rather than the full URL as a metric label. Otherwise each SKU can produce a new time series, making the metrics system work harder as your catalog grows. Keep credentials and full request or response bodies out of routine logs.

**Key points**
- Zero units, no record, and no answer are three different outcomes.
- Transport timeouts do not replace an end-to-end time budget.
- Slow calls and retries both increase work in flight during a dependency incident.
- A stock lookup is not a reservation.

## What a Declarative HTTP Interface Is NOT

```mermaid
flowchart LR
    Interface["HTTP interface"] --> Client["Outbound client"]
    Client -.-> Route["Server route"]
    Client -.-> Policy["Failure policy"]
    Client -.-> Local["Local method semantics"]
```

1. The `HTTP interface` describes requests for an `Outbound client`; the solid arrow is what the interface actually provides.
2. The dotted arrow from `Outbound client` to `Server route` marks a separate concern: the client uses a route but does not register one.
3. The dotted arrow from `Outbound client` to `Failure policy` marks decisions that must be designed separately, such as retries or how to expose an outage.
4. The dotted arrow from `Outbound client` to `Local method semantics` marks a resemblance in Java syntax, not equivalent runtime behavior.

### Not a Server Route

An outbound client starts requests. A server route accepts them and dispatches to code that produces a response. Registering `InventoryHttp` as a bean in checkout does not make checkout serve `/v1/stock/{sku}`. Inventory still needs its own server endpoint. Check the direction first when debugging a `404`: inspect the host checkout actually called before looking for a missing mapping in checkout.

### Not a Failure Policy

A failure policy is a decision about what to do when a request fails. `@GetExchange` makes no distinction between a business-level missing stock record, a deployment with the wrong path, and a network interruption. The gateway may translate the contracted absence, while the caller decides whether it can proceed without inventory. Keep those decisions out of a broad catch that returns a plausible value to every caller.

### Not an In-Process Call

An in-process call stays inside the same running application. This method crosses a service boundary even though it looks like any other Java call. If you call it while holding a database transaction open, you can hold connections or locks while waiting on the network. Rolling back the local transaction also cannot undo an HTTP operation that another service already committed. Keep network waits out of short local transactions where the workflow allows it, and design remote writes so the caller can handle an uncertain outcome.

**Key points**
- An outbound proxy is not an inbound route.
- Request declarations do not resolve failures for the application.
- Java method syntax does not remove network latency or separate commit boundaries.

## Putting It All Together

Test the boundary where the most expensive mistakes occur. A fake `InventoryHttp` can tell you whether checkout handles a known zero count, but it cannot tell you whether `@RequestParam("warehouse")` generated the right URL. Use `MockRestServiceServer` to intercept requests from a `RestClient.Builder`, assert the outgoing request, and supply a response without starting a real inventory service.

```mermaid
flowchart LR
    Test["Contract test"] --> Gateway["InventoryGateway"]
    Gateway --> Proxy["InventoryHttp proxy"]
    Proxy --> Server["MockRestServiceServer"]
    Server --> Result["Observed result"]
    Result --> Check["Assertions"]
```

1. The `Contract test` binds a mock server to a builder and creates the same proxy and gateway used by the application.
2. `InventoryGateway` calls inventory and will translate the agreed missing-record status.
3. The `InventoryHttp proxy` processes the real exchange annotations to create the HTTP request.
4. `MockRestServiceServer` checks the request and supplies the configured status and body instead of sending traffic over a socket.
5. `Observed result` is the decoded record, translated absence, or propagated exception from the call.
6. `Assertions` check the observed result, and server verification confirms the expected request was actually made.

The test uses JUnit Jupiter and Spring Test. In a Boot MVC service, `spring-boot-starter-webmvc-test` supplies the test dependencies used here. The test does not load the application context: it binds the mock server before building the client and keeps the same adapter and proxy construction as production. It deliberately does not install the production JDK request factory because the mock server supplies the test request factory.

```java
package com.example.checkout;

import java.util.Optional;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.HttpServerErrorException;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.support.RestClientAdapter;
import org.springframework.web.service.invoker.HttpServiceProxyFactory;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.method;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.requestTo;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withStatus;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;

class InventoryHttpTest {

    private static final String BASE_URL = "http://inventory.example";
    private static final String STOCK_URL = BASE_URL + "/v1/stock/BK-42?warehouse=east";

    private MockRestServiceServer server;
    private InventoryGateway gateway;

    @BeforeEach
    void setUp() {
        RestClient.Builder builder = RestClient.builder().baseUrl(BASE_URL);
        server = MockRestServiceServer.bindTo(builder).build();
        RestClient client = builder.build();
        InventoryHttp inventory = HttpServiceProxyFactory
                .builderFor(RestClientAdapter.create(client))
                .build()
                .createClient(InventoryHttp.class);
        gateway = new InventoryGateway(inventory);
    }

    @Test
    void sendsWarehouseAndDecodesStock() {
        server.expect(requestTo(STOCK_URL))
                .andExpect(method(HttpMethod.GET))
                .andRespond(withSuccess(
                        """
                        {"sku":"BK-42","available":7}
                        """, MediaType.APPLICATION_JSON));

        assertEquals(Optional.of(new StockResponse("BK-42", 7)),
                gateway.findStock("BK-42", "east"));
        server.verify();
    }

    @Test
    void translatesMissingStock() {
        server.expect(requestTo(STOCK_URL))
                .andRespond(withStatus(HttpStatus.NOT_FOUND));

        assertEquals(Optional.empty(), gateway.findStock("BK-42", "east"));
        server.verify();
    }

    @Test
    void doesNotTranslateServerFailureToMissingStock() {
        server.expect(requestTo(STOCK_URL))
                .andRespond(withStatus(HttpStatus.INTERNAL_SERVER_ERROR));

        assertThrows(HttpServerErrorException.class,
                () -> gateway.findStock("BK-42", "east"));
        server.verify();
    }
}
```

Run `mvn -Dtest=InventoryHttpTest test` from the Maven project. The success test catches a renamed query parameter without running inventory. The two failure tests protect the distinction that mattered at the start: an answer that says there is no stock record is not the same as a request that failed to get an answer.

This test does not prove that the real inventory deployment behaves like the stub, nor does it exercise DNS, sockets, or transport timeouts. For those checks, use a separate test with a listening HTTP server and the production client configuration. Validate assumptions about the real server's status and body format with the team that owns inventory. The interface makes those assumptions easy to find; it doesn't keep the two deployments in sync.

You now have one place to change `warehouse` on the wire, one place to choose where requests go and how long the transport can wait, and one place to decide what a missing stock record means. If inventory changes its URL, checkout's business code need not change. Timeouts, server errors, and unreadable bodies remain visible as failures. Checkout still relies on inventory to return stock for the requested warehouse and on the assumption that a `404` means the record is missing.

**Key points**
- Test the method and URL at the HTTP boundary, not just at a mocked Java method.
- Assert that expected absence translates and unexpected failure propagates.
- Use a separate network-level check for the real transport and provider behavior.
