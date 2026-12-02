# Stubbing HTTP Services with WireMock

Checkout asks the inventory service whether warehouse `BLR` has any `MUG-42` mugs left. If the service returns a stock record, checkout uses the available quantity. If the service returns HTTP `404`, checkout treats the record as missing. If the service returns `503`, checkout needs to know that inventory is unavailable, not that the mugs are gone.

Your first test replaces `InventoryClient` with an object that returns the answer you specify. It checks the checkout decision, but it cannot catch a change from `warehouse=BLR` to `location=BLR`. Nothing in that test constructs or sends an HTTP request.

You replace the service instead of the client. The test starts a local HTTP server and configures a *stub*: a rule that pairs a request pattern with a response to send. Now the production client constructs the URL, sends headers, reads the status, and decodes the JSON.

That exposes a second problem. WireMock returns `404` when no stub matches, so the wrong request can still make the missing-stock test pass. The test becomes useful when it checks both what the client returns and whether the server recognized what the client sent.

**WireMock is a programmable HTTP server that matches real requests against test-defined rules and records the exchanges so you can check both sides of an HTTP interaction.**

## Choose the HTTP Boundary

The boundary is the point where the application sends an HTTP request to a separate service. Keep the code on your side of that boundary real: URL construction, headers, the HTTP transport, status handling, and JSON conversion. Replace the server on the other side. Nothing in this test needs to start checkout’s own HTTP listener.

Loopback is a network interface that routes traffic back to the same machine. WireMock listens on it, so the client still uses a real socket without calling a shared inventory environment. A broken URI or missing header now changes what the test server receives, rather than disappearing into a prearranged Java return value.

```mermaid
flowchart LR
    Caller["Checkout code"] --> Client["InventoryClient"]
    Client --> Server["WireMock"]
    Server --> Reply["Scripted stock reply"]
    Reply --> Client
```
1. **Checkout code** asks **InventoryClient** for stock and gets a Java result back. The lesson tests that client directly so a checkout rule cannot obscure an HTTP failure.
2. **InventoryClient** sends a real HTTP request to **WireMock** over loopback. The same client code can send the request to the real inventory service when configured with a different address.
3. **WireMock** compares the received request with the configured rules and chooses a **Scripted stock reply** when a rule matches.
4. The **Scripted stock reply** comes back over HTTP. **InventoryClient** interprets the status and, on success, converts the response body into a stock record.

Use the standalone WireMock artifact in test scope. Its bundled, relocated dependencies keep WireMock’s server stack separate from the application’s HTTP and JSON dependencies. It still runs in the test JVM; “standalone” here does not mean you need a second process. The example pins a WireMock release and uses Spring Boot’s dependency management for the Spring and test libraries.

`pom.xml`:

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
    <artifactId>inventory-http</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-restclient</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-jackson</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-test</artifactId>
            <scope>test</scope>
        </dependency>
        <dependency>
            <groupId>org.wiremock</groupId>
            <artifactId>wiremock-standalone</artifactId>
            <version>3.13.1</version>
            <scope>test</scope>
        </dependency>
    </dependencies>
</project>
```

`InventoryClient` receives a configured Spring `RestClient` through its constructor. Its contract is narrow: an explicit `404` becomes an empty `Optional`, a successful JSON response becomes a `Stock`, and other HTTP failures propagate. Do not catch every client exception and return empty. A `503`, a socket failure, and a missing stock record call for different checkout decisions.

```java
package com.example.inventory;

import java.util.Optional;

import org.springframework.http.MediaType;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestClient;

public final class InventoryClient {
    private final RestClient http;

    public InventoryClient(RestClient http) {
        this.http = http;
    }

    public Optional<Stock> findStock(String sku, String warehouse) {
        try {
            Stock stock = http.get()
                    .uri("/v1/stock/{sku}?warehouse={warehouse}", sku, warehouse)
                    .accept(MediaType.APPLICATION_JSON)
                    .retrieve()
                    .body(Stock.class);
            if (stock == null) {
                throw new IllegalStateException("Inventory returned an empty body");
            }
            return Optional.of(stock);
        } catch (HttpClientErrorException.NotFound failure) {
            return Optional.empty();
        }
    }

    public record Stock(String sku, int available) {}
}
```

This client assumes the provider uses `404` to mean a missing stock record on the configured route. If the provider also uses `404` for distinct failures and supplies a machine-readable error code, use that code to distinguish them. A stub can check how your client applies the rule, but it cannot establish what the provider actually promises.

**Key points**
- Replace the upstream server, not the HTTP client code you want to test.
- A real loopback exchange checks the wire representation without depending on a shared service.
- Keep missing data, HTTP error responses, and transport failures distinct.

## Build a Test That Can Fail

The base URL is the scheme, host, and port the client uses to reach inventory. Supply it through configuration in the application. In a test, take it from the listener that just started. A *dynamic port* is one the operating system assigns when the server binds; there is no separate “find a free port” step that another process can race.

`src/main/resources/application.yml`:

```yaml
inventory:
  base-url: '${INVENTORY_BASE_URL}'
```

Use the same client factory in the application and the test. The application creates a reusable JDK `HttpClient` and a `RestClient` that delegates requests to it. The test uses the same transport and request factory but supplies a loopback URL. This tests those settings without starting Spring; it does not test property binding or any additional customizers applied only to Boot’s `RestClient.Builder`.

```java
package com.example.inventory;

import java.net.http.HttpClient;
import java.time.Duration;

import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

@Configuration(proxyBeanMethods = false)
public class InventoryHttpConfiguration {
    static final Duration DEFAULT_READ_TIMEOUT = Duration.ofSeconds(2);

    @Bean(destroyMethod = "close")
    HttpClient inventoryTransport() {
        return newTransport();
    }

    @Bean
    InventoryClient inventoryClient(
            RestClient.Builder builder,
            @Qualifier("inventoryTransport") HttpClient transport,
            @Value("${inventory.base-url}") String baseUrl) {
        return clientAt(builder, transport, baseUrl, DEFAULT_READ_TIMEOUT);
    }

    static HttpClient newTransport() {
        return HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1)
                .connectTimeout(Duration.ofSeconds(1))
                .build();
    }

    static InventoryClient clientAt(
            RestClient.Builder builder, HttpClient transport,
            String baseUrl, Duration readTimeout) {
        JdkClientHttpRequestFactory requests = new JdkClientHttpRequestFactory(transport);
        requests.setReadTimeout(readTimeout);
        return new InventoryClient(
                builder.baseUrl(baseUrl).requestFactory(requests).build());
    }
}
```

A *fixture* is the setup and cleanup owned by a test. This fixture gives each case its own server, stub mappings, and request journal—the server’s record of what it received. Keep the server reference rather than assigning a process-wide WireMock destination. A test that uses a different fixture cannot accidentally register its mappings or verify requests against yours.

```java
package com.example.inventory;

import java.net.http.HttpClient;
import java.time.Duration;

import com.github.tomakehurst.wiremock.WireMockServer;
import org.springframework.web.client.RestClient;

import static com.github.tomakehurst.wiremock.core.WireMockConfiguration.wireMockConfig;

final class InventoryStub implements AutoCloseable {
    private final WireMockServer server =
            new WireMockServer(wireMockConfig().bindAddress("127.0.0.1").dynamicPort());
    private final HttpClient transport = InventoryHttpConfiguration.newTransport();

    void start() {
        server.start();
    }

    WireMockServer server() {
        return server;
    }

    InventoryClient client() {
        return client(InventoryHttpConfiguration.DEFAULT_READ_TIMEOUT);
    }

    InventoryClient client(Duration readTimeout) {
        return InventoryHttpConfiguration.clientAt(
                RestClient.builder(), transport,
                "http://127.0.0.1:" + server.port(), readTimeout);
    }

    @Override
    public void close() {
        try {
            server.stop();
        } finally {
            transport.close();
        }
    }
}
```

Match the path and query parameters separately. `urlPathEqualTo` checks the path without the query string; `withQueryParam` checks the value that matters to the provider. This avoids freezing the order of query parameters. It does not prohibit extra parameters. The exact `Accept` matcher below is intentional because this client sends only `application/json`; a test should not enforce one spelling of a header value if the provider accepts multiple equivalent forms.

```mermaid
flowchart TD
    Listener["Dynamic listener"] --> Client["Client bound to listener"]
    Client --> Pattern["Method, path, query and header"]
    Pattern -->|Match| Stub["Configured response"]
    Pattern -->|No match| Default["Default 404"]
    Stub --> Check["Result and request checks"]
    Default --> Check
```
1. **Dynamic listener** binds to loopback and gets an available port. The test uses that port to build the **Client bound to listener**.
2. The **Client bound to listener** makes an HTTP request. WireMock compares its **Method, path, query and header** with the registered pattern.
3. On **Match**, WireMock sends the **Configured response**, which may itself be a `404`.
4. On **No match**, WireMock sends its **Default 404**. The client cannot distinguish these two branches by status alone.
5. **Result and request checks** use the decoded client result and the server journal. Together they can distinguish a recognized request from one that fell through to the default.

Here is the wrong test. The only stub expects `BLR`, but the client requests `PNQ`. The result assertion and the path-only verification both pass: journal verification can count a request even if no stub served it.

```java
package com.example.inventory;

import static com.github.tomakehurst.wiremock.client.WireMock.aResponse;
import static com.github.tomakehurst.wiremock.client.WireMock.equalTo;
import static com.github.tomakehurst.wiremock.client.WireMock.get;
import static com.github.tomakehurst.wiremock.client.WireMock.getRequestedFor;
import static com.github.tomakehurst.wiremock.client.WireMock.urlPathEqualTo;
import static org.assertj.core.api.Assertions.assertThat;

final class UnverifiedAbsenceExample {
    void acceptsTheWrongWarehouse() {
        try (InventoryStub fixture = new InventoryStub()) {
            fixture.start();
            fixture.server().stubFor(get(urlPathEqualTo("/v1/stock/MUG-42"))
                    .withQueryParam("warehouse", equalTo("BLR"))
                    .willReturn(aResponse().withStatus(404)));

            assertThat(fixture.client().findStock("MUG-42", "PNQ")).isEmpty(); // Default 404 passes.
            fixture.server().verify(1, getRequestedFor(urlPathEqualTo("/v1/stock/MUG-42")));
        }
    }
}
```

The right tests assert the domain value, verify the request details, and reject unmatched requests. In the `404` case, there is only one mapping. A matching journal entry with no unmatched requests demonstrates that the client reached the configured missing-record case. The success case checks the quantity as well as the SKU, so a client that merely gets a `200` without reading the body cannot pass.

```java
package com.example.inventory;

import com.github.tomakehurst.wiremock.WireMockServer;
import org.junit.jupiter.api.Test;

import static com.github.tomakehurst.wiremock.client.WireMock.aResponse;
import static com.github.tomakehurst.wiremock.client.WireMock.equalTo;
import static com.github.tomakehurst.wiremock.client.WireMock.get;
import static com.github.tomakehurst.wiremock.client.WireMock.getRequestedFor;
import static com.github.tomakehurst.wiremock.client.WireMock.okJson;
import static com.github.tomakehurst.wiremock.client.WireMock.urlPathEqualTo;
import static org.assertj.core.api.Assertions.assertThat;

class InventoryClientTest {
    @Test
    void readsStockForTheRequestedWarehouse() {
        try (InventoryStub fixture = new InventoryStub()) {
            fixture.start();
            WireMockServer server = fixture.server();
            server.stubFor(get(urlPathEqualTo("/v1/stock/MUG-42"))
                    .withQueryParam("warehouse", equalTo("BLR"))
                    .withHeader("Accept", equalTo("application/json"))
                    .willReturn(okJson("""
                            {"sku":"MUG-42","available":7}
                            """)));

            assertThat(fixture.client().findStock("MUG-42", "BLR"))
                    .contains(new InventoryClient.Stock("MUG-42", 7));
            verifyStockLookup(server);
        }
    }

    @Test
    void mapsAnExplicitMissingStockResponseToEmpty() {
        try (InventoryStub fixture = new InventoryStub()) {
            fixture.start();
            WireMockServer server = fixture.server();
            server.stubFor(get(urlPathEqualTo("/v1/stock/MUG-42"))
                    .withQueryParam("warehouse", equalTo("BLR"))
                    .withHeader("Accept", equalTo("application/json"))
                    .willReturn(aResponse().withStatus(404)));

            assertThat(fixture.client().findStock("MUG-42", "BLR")).isEmpty();
            verifyStockLookup(server);
        }
    }

    private static void verifyStockLookup(WireMockServer server) {
        server.verify(1, getRequestedFor(urlPathEqualTo("/v1/stock/MUG-42"))
                .withQueryParam("warehouse", equalTo("BLR"))
                .withHeader("Accept", equalTo("application/json")));
        assertThat(server.findAllUnmatchedRequests()).isEmpty(); // Reject the fallback 404.
    }
}
```

**Key points**
- Start the dynamic listener before constructing the destination URL.
- Match semantic request fields rather than the complete query string.
- A request-count assertion does not prove a stub matched.
- Check both the client result and the server’s evidence when fallback could look like success.

## Under the Hood

There are two paths through the system. The *setup path* starts a listener and registers response rules. The *request path* sends bytes through the network stack and gets bytes back. The distinction matters: registering a rule does not test the client, and verifying a request does not send it again.

```mermaid
sequenceDiagram
    participant T as Test
    participant W as WireMock
    participant I as InventoryClient
    participant R as RestClient
    participant H as JDK HTTP
    participant J as Jetty
    T->>W: Start on dynamic port
    W->>J: Bind loopback listener
    J-->>W: Listener ready
    T->>W: Register StubMapping
    T->>I: Call findStock
    I->>R: Execute exchange with body(Stock.class)
    R->>H: Execute GET
    H->>J: Send HTTP request
    J->>W: Dispatch request
    W-->>J: Provide rendered stub response or fallback 404
    J-->>H: Send status, headers, and body
    H-->>R: Expose status, headers, and body stream
    R-->>I: Return decoded Stock on success
    I-->>T: Return Optional containing Stock
    T->>W: Verify request count
    W-->>T: Return normally
```
1. **Test** calls `WireMockServer.start()` on **WireMock**. The server was constructed with a loopback address and a dynamic port request; it did not yet have a usable destination for the client.
2. **WireMock** starts **Jetty**, its embedded HTTP server. Jetty binds the listening socket. Letting the operating system choose the port at bind time avoids a race between picking and claiming a port.
3. **Jetty** completes startup, so the listener is ready for **WireMock** to use. The fixture subsequently reads the assigned port with `WireMockServer.port()` and gives it to the client factory.
4. **Test** calls `stubFor` on **WireMock**. The Java builders produce a `StubMapping` containing a `RequestPattern` and a `ResponseDefinition`. Registration stores that mapping in the embedded server through its in-process interface; no inventory request goes over the socket.
5. **Test** invokes `InventoryClient`, which calls **RestClient**. The URI template supplies the path and query, and `accept` sets the header. `retrieve()` prepares response handling; the terminal `body(Stock.class)` call triggers the exchange.
6. **RestClient** uses `JdkClientHttpRequestFactory` to create a `ClientHttpRequest`. Execution delegates to **JDK HTTP**, the configured `java.net.http.HttpClient`. The caller waits for the result while the JDK client handles socket I/O.
7. **JDK HTTP** sends the HTTP request to **Jetty** over loopback. An existing connection may be reused; the fact that a new WireMock request was recorded does not mean a new TCP connection was opened.
8. **Jetty** parses the request and dispatches it to **WireMock** on the server side. `StubRequestHandler` handles the stub request. WireMock compares the incoming method, path, query values, and headers with the registered request patterns.
9. **WireMock** supplies **Jetty** with the rendered response for the selected mapping, or the default response if no mapping applies. During the exchange, WireMock records a `ServeEvent` in its request journal. The journal is server-side evidence, not an acknowledgment that the caller read the response body.
10. **Jetty** writes the status, headers, and body back to **JDK HTTP**. This is the actual HTTP response path, not a Java return of the fixture’s JSON string to the calling test.
11. **JDK HTTP** exposes the received status, headers, and body to **RestClient** through the Spring request factory’s response. Reading and decoding the body are still the caller’s responsibility.
12. **RestClient** checks the response status before decoding a successful body. A Jackson-backed `HttpMessageConverter` reads the JSON into `Stock`; `InventoryClient` wraps it for **Test**. On the `404` path, `RestClient` throws `HttpClientErrorException.NotFound` instead, and `InventoryClient` turns that into an empty result.
13. **Test** calls `WireMockServer.verify` on **WireMock**. Verification compares another request pattern against the recorded requests; it does not rerun the registered mapping or replay the traffic.
14. **WireMock** returns normally when the count matches. The test can separately ask for unmatched requests because the count alone answers only how many recorded requests fit the verification pattern.

At startup, `WireMockApp` holds the server’s application state, including the mappings and request journal. A mapping is a rule installed before a call. A journal entry is evidence created during a call. A test may have three mappings and only one journal entry, or one mapping and several entries. That difference is what lets you ask “did we make another attempt?” independently of how many responses you scripted.

The test method runs on a JUnit thread, but the HTTP work is not a single Java call stack: the JDK client drives socket I/O and Jetty uses server threads to process incoming requests. The difference matters when a test ends early. If the client stops waiting, the server may still be handling the request. Closing or resetting a shared server at that point can affect traffic that another test is still expecting.

### See It Yourself

Debug `readsStockForTheRequestedWarehouse`. Put breakpoints in `WireMockServer.stubFor`, `JdkClientHttpRequestFactory.createRequest`, and `WireMockServer.verify`. The first breakpoint is setup, the second is request creation, and the third reads back evidence. At the last breakpoint, inspect `server.getAllServeEvents()` to compare the received request with the rule you installed.

To see the fallback, temporarily change only the client’s warehouse argument to `PNQ`. In the missing-stock case, the empty result assertion still passes. The full request verification fails, and the journal lets you inspect the actual warehouse without guessing what URI the client built.

**Key points**
- `StubMapping` describes what to serve; `ServeEvent` records what happened.
- The terminal `body` call triggers the exchange, and status handling runs before JSON decoding.
- The JUnit caller, JDK HTTP transport, and Jetty server do different work on different threads.
- Verification queries the journal rather than making another HTTP request.

## Make Failures Deterministic

A *scenario* is a named state machine inside a WireMock server. A mapping can require a current state and change that state when it serves a request. This lets you describe a service that fails once and then recovers without using sleeps or replacing mappings halfway through the test.

When eligible mappings overlap, *priority* decides which one wins: lower numbers have higher priority. Without an explicit priority, a mapping gets priority `5`; if eligible mappings have the same priority, the most recently registered one wins. The example gives the initial failure priority `1` and the normal reply priority `10`. Registering the normal reply last no longer changes the first result.

The second test uses a *fixed delay*, a known wait before WireMock sends its scripted response. The client fixture sets a shorter read timeout, which is how long this request factory allows the exchange to wait under its read-timeout handling. The test checks the client’s I/O failure rather than treating the delay as an HTTP status.

```java
package com.example.inventory;

import java.time.Duration;

import com.github.tomakehurst.wiremock.WireMockServer;
import org.junit.jupiter.api.Test;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestClientResponseException;

import static com.github.tomakehurst.wiremock.client.WireMock.aResponse;
import static com.github.tomakehurst.wiremock.client.WireMock.equalTo;
import static com.github.tomakehurst.wiremock.client.WireMock.get;
import static com.github.tomakehurst.wiremock.client.WireMock.getRequestedFor;
import static com.github.tomakehurst.wiremock.client.WireMock.okJson;
import static com.github.tomakehurst.wiremock.client.WireMock.urlPathEqualTo;
import static com.github.tomakehurst.wiremock.stubbing.Scenario.STARTED;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class InventoryFailureTest {
    @Test
    void reportsUnavailableThenAcceptsTheRecoveredService() {
        try (InventoryStub fixture = new InventoryStub()) {
            fixture.start();
            WireMockServer server = fixture.server();
            server.stubFor(get(urlPathEqualTo("/v1/stock/MUG-42"))
                    .withQueryParam("warehouse", equalTo("BLR"))
                    .atPriority(1) // Win over the normal reply while Started.
                    .inScenario("inventory recovery")
                    .whenScenarioStateIs(STARTED)
                    .willSetStateTo("Recovered")
                    .willReturn(aResponse().withStatus(503)));
            server.stubFor(get(urlPathEqualTo("/v1/stock/MUG-42"))
                    .withQueryParam("warehouse", equalTo("BLR"))
                    .atPriority(10)
                    .willReturn(okJson("""
                            {"sku":"MUG-42","available":7}
                            """)));

            InventoryClient client = fixture.client();
            assertThatThrownBy(() -> client.findStock("MUG-42", "BLR"))
                    .isInstanceOfSatisfying(RestClientResponseException.class,
                            failure -> assertThat(failure.getStatusCode().value()).isEqualTo(503));
            assertThat(client.findStock("MUG-42", "BLR"))
                    .contains(new InventoryClient.Stock("MUG-42", 7));

            server.verify(2, getRequestedFor(urlPathEqualTo("/v1/stock/MUG-42"))
                    .withQueryParam("warehouse", equalTo("BLR")));
            assertThat(server.findAllUnmatchedRequests()).isEmpty();
        }
    }

    @Test
    void reportsAnIoFailureWhenTheResponseIsDelayed() {
        try (InventoryStub fixture = new InventoryStub()) {
            fixture.start();
            fixture.server().stubFor(get(urlPathEqualTo("/v1/stock/MUG-42"))
                    .withQueryParam("warehouse", equalTo("BLR"))
                    .willReturn(okJson("""
                            {"sku":"MUG-42","available":7}
                            """).withFixedDelay(2_000)));

            InventoryClient client = fixture.client(Duration.ofMillis(350)); // Shorter than the delay.
            assertThatThrownBy(() -> client.findStock("MUG-42", "BLR"))
                    .isInstanceOf(ResourceAccessException.class);
        }
    }
}
```

```mermaid
stateDiagram-v2
    [*] --> Started
    Started --> Recovered: First matching GET returns 503
    Recovered --> Recovered: Later matching GET returns 200
```
1. The initial marker leads to **Started**, the default state of `inventory recovery` in this fresh server.
2. In **Started**, the first matching `GET` selects the higher-priority failure mapping. It scripts `503` and changes the scenario to **Recovered**.
3. In **Recovered**, the failure mapping is no longer eligible. The normal mapping serves later matching requests with `200` and does not change the state, so the scenario stays **Recovered**.

The recovery test makes two explicit calls. It does not demonstrate automatic retry. If you later test a retrying caller, invoke that caller once and verify how many requests actually reached the server. Otherwise a second call written by the test can conceal the absence of a retry in the application.

Scenario state belongs to the named scenario on that server, not to a user, thread, or SKU. Do not use one shared scenario to prescribe the results of concurrent requests. And keep the normal mapping narrow: a catch-all mapping could serve a malformed request, leaving the unmatched-request list empty even though the intended rule never ran.

The delay test does not assert that the call finishes in exactly `350 ms`. Scheduling and CPU contention can affect how soon the caller observes a timeout. `ResourceAccessException` also covers other I/O failures, so the assertion alone is not proof of the precise cause. The listening fixture and controlled delay target the slow-response case; if it fails unexpectedly, inspect the exception cause and the server evidence rather than tightening an elapsed-time assertion.

A fresh server per test buys isolation at the cost of startup time, sockets, threads, and journal memory. Dynamic ports avoid collisions, not resource exhaustion. If a large suite shares a server to cut startup cost, reset mappings, scenario state, and request history between cases, and keep overlapping tests from using that server while a reset is possible. Keep the journal enabled in tests that verify traffic, and avoid sending large or sensitive payloads just to exercise a status code.

**Key points**
- Give overlapping mappings explicit priorities and keep fallback patterns narrow.
- Scenario state is server-wide for a given scenario name, not private to a caller.
- Assert the failure the client exposes rather than an exact elapsed time.
- Dynamic ports solve port ownership; they do not make parallel fixtures free.

## What WireMock Is NOT

A provider contract is an agreement about the requests a service accepts and the responses it promises. A representative environment is one with the real components or infrastructure relevant to the behavior you want to measure. Those checks answer different questions from a local exchange against a scripted server.

```mermaid
flowchart TD
    Question["What can break?"] -->|Client rule| Unit["In-process test"]
    Question -->|HTTP translation| Stub["WireMock test"]
    Question -->|Provider behavior| Contract["Provider contract check"]
    Question -->|Capacity or network| Environment["Representative environment"]
```
1. **What can break?** separates the evidence you need before you choose the test.
2. For a **Client rule** that does not depend on HTTP, an **In-process test** checks the rule directly, without taking a port or starting a server.
3. For **HTTP translation**, a **WireMock test** checks the request emitted and the result decoded by the real client.
4. For **Provider behavior**, a **Provider contract check** compares expectations with evidence from the provider, rather than another copy of the consumer’s assumptions.
5. For **Capacity or network**, a **Representative environment** includes the network path and competing workloads that the loopback test leaves out.

### Not the Provider’s Contract

`okJson` sends the JSON you wrote. It cannot tell you whether the provider still sends `available`, or whether a `404` means the same thing in its next release. Keep fixtures small and trace important fields and status codes to a provider-owned specification, example, or verified contract. A wrong assumption copied into the client and stub can make both agree while production fails.

### Not a Production Network

A delayed response on loopback exercises a branch in the client. It does not reproduce your production DNS lookup, TLS negotiation, gateway behavior, or connection pressure. For example, a request can time out behind a busy gateway before inventory starts processing it. That failure can look much like a slow inventory response to the caller, but the fix is different. Use a production-like path when distinguishing those causes matters.

### Not a Replacement for a Unit Test

If the question is whether checkout offers a pickup slot when available stock is zero, pass a zero-stock record to the checkout logic. You do not need a local server for every quantity or checkout decision. Spend the extra fixture cost on the cases where an HTTP detail could change the outcome: a query parameter, an unexpected status, a read failure, or a JSON field the client must decode.

**Key points**
- A passing stub test proves behavior against the fixture, not what the provider promises.
- Loopback fault cases exercise client behavior, not production network capacity.
- Use HTTP tests for behavior that can actually fail at the HTTP boundary.

## Putting It All Together

Put the application classes under `src/main/java/com/example/inventory` and the fixture and JUnit classes under `src/test/java/com/example/inventory`. The wrong example is illustrative and is not a JUnit test. Run the two focused classes from the directory containing `pom.xml`:

```bash
mvn -Dtest=InventoryClientTest,InventoryFailureTest test
```

For each new case, write down the request the provider must receive, the response it will send, and the distinction the caller must preserve. For inventory, `warehouse=BLR` must be present, a `200` with seven units must decode to seven units, an explicit `404` must become missing stock, and a `503` must remain a failure. If there is no meaningful distinction in the client, you probably do not need another fixture.

When an assertion fails, work from the server evidence before changing the stub. With an enabled, intact journal, check whether the lookup has no recorded entry, has an unmatched entry, or has a matched entry that identifies the selected mapping. A matched entry does not establish what the client received or decoded.

```mermaid
flowchart TD
    Result["Unexpected client result"] --> Journal["Inspect request journal"]
    Journal -->|No entry| Destination["Check destination and connection"]
    Journal -->|Unmatched entry| Pattern["Compare request with pattern"]
    Journal -->|Matched entry| Response["Inspect selected response"]
    Response -->|Selected response is correct| Decode["Check response receipt, status handling, and decoding"]
```
1. An **Unexpected client result** sends you to **Inspect request journal**. Check what the server saw before loosening a matcher or changing a client assertion.
2. With **No entry**, **Check destination and connection**: confirm the client used this fixture’s host and port and that the listener was already running. For an exchange that timed out, an empty snapshot alone does not prove the server never received it.
3. With an **Unmatched entry**, **Compare request with pattern**. Inspect the method, path, query, and headers to identify the first actual difference.
4. With a **Matched entry**, **Inspect selected response**. An overlapping rule can match the request but send a different response from the one you expected.
5. If the selected response is correct, **Check response receipt, status handling, and decoding**. Confirm that the client received the response intact before tracing how it mapped the status and decoded the body.

**Key points**
- Test successful decoding, meaningful HTTP statuses, and transport failures separately.
- Use the journal to distinguish a wrong destination, an unmatched request, and a wrong response.
- Preserve provider-relevant details in matchers without freezing incidental formatting.
