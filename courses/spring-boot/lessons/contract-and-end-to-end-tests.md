# Contract and End-to-End Tests

The checkout team changes how it reads shipping quotes. Its tests still pass: a test double, an object that stands in for the shipping service, returns a quote with `feeCents: 499`. Meanwhile, the shipping team renames the field to `priceCents`. Both teams ship. The first real checkout can no longer read the delivery fee.

The teams add one rule: checkout must be able to send `GET /quotes/94107` and read an integral JSON field named `feeCents` with a value from `0` through `Integer.MAX_VALUE` in an HTTP `200` JSON response. Checkout tests its real HTTP client against a small server that follows the rule. Shipping tests its real HTTP endpoint against the same rule.

Both checks pass. A deployment still fails because checkout routes its requests to the wrong shipping address. The two checks tested each side of the agreement, but neither used the address from the deployment.

The teams keep the fast checks and add one test that starts both applications, configures checkout with shipping's actual address, and calls checkout over HTTP. Now they can distinguish a broken agreement from a broken connection without making every test start both services.

**A contract test verifies an agreement at a service boundary, while an end-to-end test verifies that a user-visible outcome works across the real components inside a declared boundary.**

## Choose the Boundary

A *consumer* calls an API; a *provider* implements it. Here, Checkout consumes Shipping's quote API. A contract describes what Checkout sends and what it must be able to rely on in return. It should not freeze details that Checkout doesn't use, such as JSON field order, an optional `currency` field, or the provider's Java class names.

An end-to-end test starts at the boundary that matters to the user. For this lesson, that boundary is Checkout's HTTP endpoint, not a browser. The path ends when Checkout returns a total after calling Shipping. Both applications run real HTTP servers. They share a JVM, the process that runs the Java code. This scope includes serialization, network sockets, configuration, and application wiring. It does not include deployed service discovery, TLS, a gateway, or separate process lifecycles.

```mermaid
flowchart LR
    Consumer["Checkout client"] --> Stub["Contract stub"]
    Verifier["Provider verifier"] --> Shipping["Shipping server"]
    Caller["Checkout caller"] --> Checkout["Checkout server"]
    Checkout --> Shipping
```

1. `Checkout client` sends an actual HTTP request to `Contract stub`, a small HTTP server that serves the agreed response. This verifies that Checkout sends the right request and can interpret the response.
2. `Provider verifier` sends the same request to `Shipping server` and checks its actual response against the agreement. This verifies that Shipping produces what Checkout needs.
3. `Checkout caller` starts the end-to-end path by sending an HTTP request to `Checkout server`, the application entry point a user of this API would call.
4. `Checkout server` calls `Shipping server`, rather than `Contract stub`, and uses the returned fee to calculate the total. The caller asserts that total.

Suppose Checkout's subtotal is 2,000 cents and Shipping charges 499 cents for ZIP code `94107`. The contract checks Shipping's request and response. The end-to-end check expects Checkout to return 2,499 cents. If the provider check passes but the end-to-end total is 2,000 cents, the provider's JSON is no longer your first suspect. Check whether Checkout used the fee or replaced it with a fallback.

Use the smallest boundary that can reveal the failure you care about. Use a unit test for arithmetic and validation, a contract test for a cross-team field rename, and an end-to-end test for a path that can fail even when each side honors the agreement.

**Key points**
- A contract protects what a consumer relies on, not everything a provider returns.
- End-to-end describes a declared boundary; it does not mean every production component is present.
- Assert the outcome that distinguishes a working path from a plausible but incorrect one.

## Build the Three Checks

Use a Maven project with Spring Boot `4.2.0` and Java `25`. Add `spring-boot-starter-webmvc` and `spring-boot-starter-restclient` as application dependencies, and `spring-boot-starter-test` with test scope. The test classes use JUnit Jupiter, AssertJ, and Jackson 3. Put application classes in `src/main/java` and test classes in `src/test/java`, following their packages. The two application classes live in sibling packages so that each scans its own controllers and services, not the other application's.

```mermaid
flowchart TD
    Agreement["Quote contract"] --> Consumer["Consumer check"]
    Agreement --> Provider["Provider check"]
    Routes["Real app addresses"] --> Journey["End-to-end check"]
```

1. `Quote contract` supplies the request path and a valid example response to `Consumer check`. The consumer check also rejects unexpected requests at the stub.
2. `Quote contract` supplies the same request path and response assertions to `Provider check`. This check reads the provider's real HTTP response.
3. `Real app addresses` supplies the actual Shipping and Checkout addresses to `End-to-end check`. It calls Checkout and asserts the final total rather than replaying only the provider interaction.

### Write the applications

Shipping uses a fixed quote schedule to keep the example independent of a database. The ZIP code `94107` costs 499 cents; other ZIP codes cost 899 cents. The Java record returned by the controller is a small data carrier. Spring MVC writes it as JSON.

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

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
class QuoteController {

    @GetMapping("/quotes/{zip}")
    Quote quote(@PathVariable("zip") String zip) {
        return new Quote("94107".equals(zip) ? 499 : 899);
    }

    record Quote(int feeCents) {}
}
```

Checkout uses Spring's synchronous `RestClient`. Rather than binding the quote to a record with a primitive `int`, it first checks the JSON field explicitly. Otherwise, depending on the binding configuration, a missing field could become `0`, which looks like valid free shipping. The client rejects a missing, fractional, out-of-range, or negative fee. Fields it doesn't need are ignored.

```java
package com.example.checkout;

import java.net.URI;
import java.time.Duration;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

import tools.jackson.databind.JsonNode;

@Component
class ShippingClient {

    private final RestClient client;

    ShippingClient(@Value("${shipping.base-url}") URI baseUrl) {
        var requests = new SimpleClientHttpRequestFactory();
        requests.setConnectTimeout(Duration.ofSeconds(2));
        requests.setReadTimeout(Duration.ofSeconds(3));
        this.client = RestClient.builder()
                .baseUrl(baseUrl.toString())
                .requestFactory(requests)
                .build();
    }

    int feeCents(String zip) {
        JsonNode quote = client.get()
                .uri("/quotes/{zip}", zip)
                .accept(MediaType.APPLICATION_JSON)
                .retrieve()
                .body(JsonNode.class);

        JsonNode fee = quote == null ? null : quote.get("feeCents");
        if (fee == null || !fee.isIntegralNumber()
                || !fee.canConvertToInt() || fee.intValue() < 0) {
            throw new IllegalStateException("Invalid shipping fee");
        }
        return fee.intValue();
    }
}
```

The checkout endpoint represents one basket with a fixed subtotal. Neither the subtotal nor the client's timeout values are recommendations for a real checkout. The fixed subtotal makes the expected total deterministic. The timeouts limit connection establishment and individual blocking reads, not the total duration of the downstream call.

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

```java
package com.example.checkout;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
class CheckoutController {

    private final ShippingClient shipping;

    CheckoutController(ShippingClient shipping) {
        this.shipping = shipping;
    }

    @GetMapping("/checkout/total/{zip}")
    Total total(@PathVariable("zip") String zip) {
        int subtotalCents = 2_000;
        return new Total((long) subtotalCents + shipping.feeCents(zip));
    }

    record Total(long totalCents) {}
}
```

For a manual local run, start Shipping on port `8081` by passing `--server.port=8081`. Checkout uses Boot's default port and gets the Shipping address from `src/main/resources/application.yml`. The tests override the address or construct the client directly. They do not require either manual process to be running.

```yaml
shipping:
  base-url: "http://localhost:8081"
```

### Write down the agreement

This example keeps the agreement in a test class so you can see exactly what gets checked. In separate repositories, publish the agreement as a versioned artifact both pipelines can fetch. A versioned artifact is a published file or package identified by a version; it lets you prove which agreement a given build verified. Copying the same assertions into both repositories doesn't maintain that link.

```java
package com.example.checkout;

import static org.assertj.core.api.Assertions.assertThat;

import tools.jackson.databind.JsonNode;

final class ShippingQuoteContract {

    static final String METHOD = "GET";
    static final String ZIP = "94107";
    static final String PATH = "/quotes/" + ZIP;
    static final String EXAMPLE = """
            {"feeCents":499,"currency":"USD"}
            """;

    private ShippingQuoteContract() {}

    static void assertQuote(JsonNode body) {
        assertThat(body).isNotNull();
        JsonNode fee = body.get("feeCents");
        assertThat(fee).as("feeCents").isNotNull();
        assertThat(fee.isIntegralNumber()).isTrue();
        assertThat(fee.canConvertToInt()).isTrue();
        assertThat(fee.intValue()).isNotNegative();
    }
}
```

Notice the difference between a rule and an example. The stub sends `499` and an extra field to demonstrate that Checkout can read a valid response without rejecting additions. The provider check allows any nonnegative fee that fits in an `int`. Pricing can change without breaking this contract. If a business rule requires an exact price for a known input, test that rule separately.

### Check the consumer against an HTTP stub

The stub uses the JDK's `HttpServer` on loopback, an address that routes back to the same machine. Port `0` asks the operating system to pick an available port when binding the server. The stub matches the request method and the complete request target, so a wrong path, verb, or unexpected query string cannot earn a successful response.

```java
package com.example.checkout;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;

import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;

class ShippingClientContractTest {

    @Test
    void readsAgreedResponseWithAnExtraField() throws IOException {
        assertThat(callStub(ShippingQuoteContract.EXAMPLE)).isEqualTo(499);
    }

    @Test
    void rejectsMissingFeeInsteadOfReturningZero() {
        assertThrows(IllegalStateException.class,
                () -> callStub("{\"currency\":\"USD\"}"));
    }

    private int callStub(String response) throws IOException {
        var stub = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        try {
            stub.createContext("/", exchange -> {
                try (exchange) {
                    if (!ShippingQuoteContract.METHOD.equals(exchange.getRequestMethod())
                            || !ShippingQuoteContract.PATH.equals(
                                    exchange.getRequestURI().toString())) {
                        exchange.sendResponseHeaders(404, -1);
                        return;
                    }

                    byte[] json = response.getBytes(StandardCharsets.UTF_8);
                    exchange.getResponseHeaders().set("Content-Type", "application/json");
                    exchange.sendResponseHeaders(200, json.length);
                    exchange.getResponseBody().write(json);
                }
            });
            stub.start();
            var address = URI.create("http://127.0.0.1:" + stub.getAddress().getPort());
            return new ShippingClient(address).feeCents(ShippingQuoteContract.ZIP);
        } finally {
            stub.stop(0);
        }
    }
}
```

The negative case deliberately sends an out-of-contract response. It tests Checkout's behavior when a bad response gets through, not a second valid provider response. It also won't pass simply because the client used the wrong path: a stub `404` causes `RestClient` to throw a different exception.

### Verify the real provider

Start only Shipping. `@SpringBootTest` with `RANDOM_PORT` starts an embedded server, unlike a test that dispatches a simulated request without a socket. `@LocalServerPort` gives the test the bound port. Parse the raw response into a JSON tree so that the assertion checks the field name on the wire, not whether two Java classes happen to agree.

```java
package com.example.checkout;

import static org.assertj.core.api.Assertions.assertThat;

import com.example.shipping.ShippingApplication;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.http.MediaType;
import org.springframework.web.client.RestClient;

import tools.jackson.databind.JsonNode;

@SpringBootTest(
        classes = ShippingApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class ShippingProviderContractTest {

    @LocalServerPort
    int port;

    @Test
    void servesTheCheckoutQuoteContract() {
        var response = RestClient.create("http://127.0.0.1:" + port)
                .get()
                .uri(ShippingQuoteContract.PATH)
                .accept(MediaType.APPLICATION_JSON)
                .retrieve()
                .toEntity(JsonNode.class);

        assertThat(response.getStatusCode().value()).isEqualTo(200);
        var contentType = response.getHeaders().getContentType();
        assertThat(contentType).isNotNull();
        assertThat(contentType.isCompatibleWith(MediaType.APPLICATION_JSON)).isTrue();
        ShippingQuoteContract.assertQuote(response.getBody());
    }
}
```

### Run both applications

Start Shipping first, then use its bound port to configure Checkout before Checkout creates its `ShippingClient`. Start both with `server.port=0`. The `try` statement closes each application context, the Spring container that owns the application's beans and server, in reverse order. Checkout shuts down before Shipping.

```java
package com.example.checkout;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.Objects;

import com.example.shipping.ShippingApplication;
import org.junit.jupiter.api.Test;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.server.servlet.context.ServletWebServerApplicationContext;
import org.springframework.web.client.RestClient;

import tools.jackson.databind.JsonNode;

class CheckoutJourneyTest {

    @Test
    void includesTheRealShippingFeeInTheTotal() {
        try (var shipping = new SpringApplicationBuilder(ShippingApplication.class)
                .run("--server.port=0");
             var checkout = new SpringApplicationBuilder(CheckoutApplication.class)
                .run("--server.port=0", "--shipping.base-url=" + addressOf(shipping))) {
            var response = RestClient.create(addressOf(checkout))
                    .get()
                    .uri("/checkout/total/94107")
                    .retrieve()
                    .toEntity(JsonNode.class);

            assertThat(response.getStatusCode().value()).isEqualTo(200);
            var total = Objects.requireNonNull(response.getBody()).get("totalCents");
            assertThat(total).isNotNull();
            assertThat(total.isIntegralNumber()).isTrue();
            assertThat(total.bigIntegerValue()).isEqualTo(java.math.BigInteger.valueOf(2_499));
        }
    }

    private String addressOf(
            org.springframework.context.ConfigurableApplicationContext context) {
        var webContext = (ServletWebServerApplicationContext) context;
        return "http://127.0.0.1:" + webContext.getWebServer().getPort();
    }
}
```

Run the narrow checks first, then run the journey. With both applications in the same Maven module, these commands run at test time; they don't require packaging an executable jar.

```bash
mvn -Dtest=ShippingClientContractTest,ShippingProviderContractTest test
mvn -Dtest=CheckoutJourneyTest test
```

**Key points**
- Drive the real consumer client against a stub and the real provider against the same agreement.
- Use a nonzero fee so the journey detects a fallback that drops shipping.
- Bind ephemeral ports and pass the bound address before constructing the dependent client.

## Under the Hood

Start with `new SpringApplicationBuilder(ShippingApplication.class).run("--server.port=0")`. Boot turns command-line arguments into configuration values and refreshes a servlet application context. That context owns a `DefaultListableBeanFactory`, which holds bean definitions and caches created singleton instances. A *bean definition* describes how to create an object; a *singleton* here means one managed instance per bean definition in that context.

During `onRefresh()`, Boot creates embedded Tomcat. It removes Tomcat's connectors at this stage. A connector handles network traffic; creating the server object does not mean that clients can connect. Spring then finishes creating the remaining non-lazy singletons. Among the MVC infrastructure, `RequestMappingHandlerMapping` discovers annotated controller methods and stores their request mappings. During `finishRefresh()`, `WebServerStartStopLifecycle` starts the web server, making its connector available. Only then is the bound random port useful to the caller.

`SpringApplicationBuilder.run()` returns the started context. The test reads Shipping's port through `getWebServer().getPort()` and includes it in Checkout's startup arguments. When Checkout creates `ShippingClient`, Spring resolves the `shipping.base-url` value for its constructor. The constructor builds the HTTP client and sets timeouts; it does not call Shipping. If the configured address is syntactically valid but points to the wrong host, Checkout can start successfully and still fail on the first request.

```mermaid
sequenceDiagram
    participant Test as Test
    participant Checkout as Checkout MVC
    participant Fees as ShippingClient
    participant Client as RestClient
    participant Shipping as Shipping MVC
    Test->>Checkout: GET /checkout/total/94107
    Checkout->>Fees: feeCents("94107")
    Fees->>Client: Request quote as JsonNode
    Client->>Shipping: GET /quotes/94107
    Shipping-->>Client: JSON with feeCents 499
    Client-->>Fees: Decoded JsonNode
    Fees-->>Checkout: Validated fee 499
    Checkout-->>Test: JSON with totalCents 2499
```

1. `Test` sends `GET /checkout/total/94107` over a socket to `Checkout MVC`. Tomcat dispatches the request on a server thread, not on the JUnit test thread.
2. `Checkout MVC` invokes the controller method, which asks `RestClient` for the fee through `ShippingClient`. This call is synchronous: the Checkout request thread waits for the response.
3. `RestClient` expands `/quotes/{zip}`, sets `Accept: application/json`, and sends the request through `SimpleClientHttpRequestFactory`. `Shipping MVC` receives it on a thread owned by Shipping's Tomcat instance.
4. `Shipping MVC` invokes `QuoteController.quote`. Spring's JSON message converter serializes the returned record and sends the response containing `feeCents: 499`.
5. `RestClient` checks for an error status before reading the body. For the successful JSON response, an HTTP message converter produces a Jackson `JsonNode` tree. `ShippingClient` validates the fee and returns `499` to `Checkout MVC`.
6. `Checkout MVC` adds the fee to the subtotal. Its JSON message converter writes `totalCents: 2499` back to `Test`, which evaluates the assertions on the JUnit thread.

Inside each server, `DispatcherServlet` asks its handler mappings to find the controller for the current request. `RequestMappingHandlerMapping` matches the HTTP method and path against the mappings it built at startup. `RequestMappingHandlerAdapter` prepares the method arguments, including the ZIP code extracted from the path, and invokes the selected method. The JSON response is written during request handling, not when Spring creates the controller. The provider test uses this same dispatch and serialization path without ever starting Checkout.

The consumer test has no Spring application context. The JUnit thread calls `ShippingClient`, and the JDK HTTP server dispatches the incoming request to the registered handler. That handler checks the request and writes bytes directly. This is cheaper than starting both applications and still exercises request construction, a socket, response status handling, and JSON parsing. It cannot discover a provider controller mapping error, because no provider controller runs.

The thread boundary also matters when a real journey writes to a database. A Spring test transaction commonly binds its resources to the test thread. A request sent to an embedded server runs on a different thread, so a rollback on the JUnit thread does not undo a commit made by the application's request handler. Seed committed data and clean up by test-owned identifiers, or use a disposable database. Do not add `@Transactional` to the journey and expect that alone to isolate its writes.

### See It Yourself

Temporarily add these levels to `application.yml` and run `mvn -Dtest=CheckoutJourneyTest test`. Read the two application startups first, then follow the two request mappings. Set a breakpoint at `CheckoutController.total` and another at `QuoteController.quote` to compare the ports and thread names in the debugger. A long pause at the provider breakpoint can exceed the client's read timeout; resume promptly if you want to observe the successful response.

```yaml
logging:
  level:
    org.springframework.web.servlet.DispatcherServlet: DEBUG
    org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping: TRACE
```

**Key points**
- Tomcat creation and port availability happen in different startup phases.
- MVC registers routes at startup and selects and invokes a handler for each request.
- Real HTTP crosses a thread boundary even when both apps run in one JVM.
- A test-thread rollback does not clean up commits made by a server thread.

## Keep the Suite Useful Under Load

The suite's cost comes from the work it starts. A stub opens a socket and writes a small response. A provider test also starts a Spring context and an embedded server. The journey starts two contexts and makes two HTTP calls for one assertion. Starting dozens of journeys in parallel can exhaust runner memory or compete for CPU. At that point, more parallelism can make a healthy service look slow.

```mermaid
flowchart TD
    Failure["Failed journey"] --> Evidence["Capture first failure"]
    Evidence --> Contract["Agreement mismatch"]
    Evidence --> Startup["Startup or routing failure"]
    Evidence --> Timeout["Downstream timeout"]
    Contract --> Compare["Compare interaction"]
    Startup --> Address["Check startup logs or bound address"]
    Timeout --> Timing["Inspect request timing"]
```

1. `Failed journey` leads to `Capture first failure`: keep the original exception, the request path, status if one arrived, and both applications' relevant logs. A rerun can lose the timing that caused the failure.
2. `Capture first failure` points to `Agreement mismatch` when the request reaches Shipping but its response violates the expected status or body. `Compare interaction` checks the observed request and response against the exact contract version in use.
3. `Capture first failure` points to `Startup or routing failure` when a process fails before binding or a request goes to the wrong destination. `Check startup logs or bound address` investigates the startup exception if a server never bound; otherwise, compare Checkout's configured URL with Shipping's actual host and port.
4. `Capture first failure` points to `Downstream timeout` when Checkout starts the Shipping call but cannot finish it within the configured wait. `Inspect request timing` compares elapsed time at both services to tell whether Shipping received the request and where the delay accumulated.

### Don't reserve a port by closing a socket

Finding an unused port and releasing it before starting Boot leaves a gap in which another test or process can bind it. This is a check-then-use race: the condition you checked need not still be true when you act.

```java
package com.example.checkout;

import java.io.IOException;
import java.net.ServerSocket;

final class ReleasedPortExample {

    int findPort() throws IOException {
        try (var probe = new ServerSocket(0)) {
            return probe.getLocalPort(); // Closing the probe releases this port.
        }
    }
}
```

The right version binds the application itself to port `0`; there is no intermediate owner. For one Boot test context, use the provider test's `RANDOM_PORT` and `@LocalServerPort`. For two explicitly managed contexts, use the journey's `run("--server.port=0")` and pass the port from the running server. A fixed port in local configuration doesn't need to leak into CI.

### Don't make the assertion weaker than the outcome

This test helper confuses a successful HTTP exchange with a correct checkout. An application that returns HTTP `200` with just the subtotal passes it. Check the status *and* the value the user depends on, as the journey does.

```java
package com.example.checkout;

import static org.assertj.core.api.Assertions.assertThat;

import org.springframework.http.ResponseEntity;

import tools.jackson.databind.JsonNode;

final class StatusOnlyAssertion {

    void verify(ResponseEntity<JsonNode> response) {
        assertThat(response.getStatusCode().value()).isEqualTo(200); // Wrong total still passes.
    }
}
```

### Make failures bounded and diagnosable

When Shipping slows down, each in-flight Checkout request can occupy a Checkout request thread while it waits. Enough waiting requests can consume the server's available workers; then new requests wait even if they don't use Shipping. Set downstream timeouts within the caller's overall request budget. Don't blindly retry a journey or lengthen all timeouts: that can hide a routing error, increase load, and delay the failure report. For a failure-path test, use a controlled stub and assert the chosen behavior, such as an error response rather than a fabricated zero fee.

Keep provider state explicit. *Provider state* means the data and conditions required before an interaction, such as a quote plan existing for a given ZIP code. This provider computes its quote without storage. If yours needs a database row, create a test-owned row and commit it before making the HTTP request. A shared staging row that another run can edit makes the supposed contract depend on who ran first.

Run contract checks on changes to either side, and run a small number of journeys where the components can start predictably. Keep a separate deployed check if the risk is in DNS, TLS, ingress, or credentials. Capture service logs and, where available, an identifier that follows a request across services. Redact credentials and customer data before saving those diagnostics as CI artifacts.

**Key points**
- Let the actual server bind port `0`; don't pass around released port numbers.
- Preserve the first failure and classify it before changing timeouts or adding retries.
- Give each run its own state, and keep full journeys few enough to run reliably.

## What Contract and End-to-End Tests Are NOT

```mermaid
flowchart LR
    Need["Question to answer"] --> Shape["What does the API promise?"]
    Need --> Journey["Does checkout work?"]
    Need --> Capacity["How much traffic can it handle?"]
    Shape --> Contract["Contract check"]
    Journey --> EndToEnd["End-to-end check"]
    Capacity --> Load["Load test"]
```

1. `Question to answer` leads to `What does the API promise?` when the risk is a change at the service boundary. `Contract check` verifies the required interaction without making every application participate.
2. `Question to answer` leads to `Does checkout work?` when the risk is in how components connect and combine their results. `End-to-end check` drives the complete declared path and asserts the outcome.
3. `Question to answer` leads to `How much traffic can it handle?` when the risk is resource exhaustion or rising latency. `Load test` applies representative traffic and measures behavior that a single successful request cannot reveal.

### Not a snapshot of the whole response

A snapshot compares a result with a stored copy. Comparing the entire quote document would reject an added field that Checkout ignores. Assert field names, types, and values that have meaning to the consumer. If an error code or header controls Checkout's behavior, include it. If a property has no effect on Checkout, don't create a release restriction by asserting it accidentally.

### Not a substitute for focused tests

Don't start two applications for every pricing branch or malformed input. A focused test of `ShippingClient` can cover missing and invalid fees with sharper diagnostics. A focused test of the pricing rule can cover `94107` and other ZIP codes. Save the journey for the failure that only appears when the actual pieces are connected.

### Not a capacity or deployment guarantee

One successful checkout says nothing about how many simultaneous checkouts the system supports. It also says nothing about whether a production gateway forwards the necessary headers. Measure capacity under controlled load. Verify infrastructure with a small check through the deployed route. Neither result can be inferred from a loopback journey.

**Key points**
- Check the fields and behaviors consumers need, not a copy of the entire response.
- Put branch coverage in focused tests and connectivity coverage in journeys.
- Use separate checks for capacity and deployment behavior.

## Putting It All Together

Consider the original rename from `feeCents` to `priceCents`. The consumer check still passes against the current agreement. The provider check fails because the actual response no longer contains `feeCents`. That's useful: it says the consumer still works with the agreed response, and the proposed provider no longer supplies it. You can reject the provider build without waiting for the full journey.

```mermaid
flowchart LR
    Agreement["Published agreement"] --> Verify["Verify both sides"]
    Verify -->|"incompatible"| Preserve["Preserve old field"]
    Preserve --> Verify
    Verify -->|"compatible"| Journey["Run checkout journey"]
    Journey -->|"passes"| Release["Release candidate"]
    Journey -->|"fails"| Diagnose["Diagnose the path"]
```

1. `Published agreement` supplies a versioned interaction to `Verify both sides`. The consumer tests against a stub that follows it, and the provider tests its real response against it.
2. If `Verify both sides` finds an incompatible change, `Preserve old field` keeps `feeCents` available while you introduce the new field. Verify again against the consumers that still rely on the old one.
3. If `Verify both sides` finds the change compatible, `Run checkout journey` uses actual app addresses and checks that the returned total includes the real fee.
4. If `Run checkout journey` passes, `Release candidate` identifies a build that meets these gates. It does not certify production infrastructure or capacity.
5. If `Run checkout journey` fails, `Diagnose the path` uses the recorded request, responses, and startup details to distinguish an agreement violation, a wiring or application failure, and a problem with the test fixture or environment.

For a safe rename, have Shipping return both field names with the same value. Deploy that compatible provider before requiring the new name in Checkout. Once consumers have migrated and no supported rollback can restore a consumer that still needs `feeCents`, retire the old field. Verify the provider against agreements for consumer versions that can actually be running, not only against the agreement from the latest commit.

The two tests earn their cost in different ways. The contract pins down what two teams can change independently. The journey establishes that those independently correct components work together at the boundary you chose. Keep both short enough that a failure tells the next engineer where to look.

**Key points**
- Verify compatibility against consumer versions that can still run or be rolled back to.
- Add a new field before removing the old one, and test the overlap.
- Use contract checks to isolate agreement failures and journey checks to detect failures of the assembled path; use the evidence to locate the cause.
