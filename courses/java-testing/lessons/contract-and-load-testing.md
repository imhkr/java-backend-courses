# Contract and Load Testing

Checkout asks the pricing service for a quote before it shows a customer what they will pay. For `SKU-42`, pricing returns `amountInCents: 1299` and `currency: "USD"`. Checkout reads those fields and displays $12.99.

A pricing developer renames `amountInCents` to `priceInCents`. Pricing’s tests still pass: they check the Java object produced by the new code. Checkout’s tests still pass: they substitute a fake pricing client that returns a Java object. The first time the new response meets the old checkout code is after deployment.

The team keeps the original field and adds a check that sends a real HTTP request to pricing. The next release passes that check, but during the evening rush, checkout requests begin timing out. A correct response is no use if it arrives after checkout has given up.

Now the team asks two questions before promoting a release. Can the deployed checkout version still use pricing’s response? And can pricing deliver usable responses while requests keep arriving at the expected rate?

**Contract testing checks that communicating systems agree on an exchange, while load testing checks that a system stays within defined limits under a specified workload.**

## Choose the Failure You Want to Catch

A **consumer** is the system that calls an interface; a **provider** is the system that serves it. Here, checkout is the consumer and pricing is the provider. An **interaction** is one request and its expected response under a known condition. The contract records the parts of that exchange the consumer relies on.

A **workload** describes the traffic a system must handle: what requests arrive, how often, and for how long. A load test compares the observed result with an acceptance limit. Both checks act as **release gates**: a failure stops promotion until the team understands and addresses it.

```mermaid
flowchart LR
    Change["Pricing change"] --> Contract["Check the exchange"]
    Contract -->|Compatible| Load["Check the workload"]
    Contract -->|Incompatible| Fix["Fix the release"]
    Load -->|Within limits| Candidate["Promotion candidate"]
    Load -->|Outside limits| Fix
```
1. A **Pricing change** enters **Check the exchange**. This catches changes to what checkout sends or reads, such as a renamed response field.
2. If the exchange is **Compatible**, **Check the workload** asks whether pricing delivers those responses at the required arrival rate. A contract check alone does not answer that.
3. If the exchange is **Incompatible**, **Fix the release** before drawing conclusions from load. Making a response faster does not make it usable.
4. If the workload stays **Within limits**, the build is a **Promotion candidate**. It has passed these two checks, not every check needed to deploy.
5. If the workload is **Outside limits**, **Fix the release** or correct the test environment. Inspect the evidence before deciding which is at fault.

For the contract, pin down `GET /quotes/SKU-42`, status `200`, the `application/json` media type, and two required fields. Use a known SKU and price so the test can distinguish a value of `1299` cents from an accidental value of `12.99`. Do not require JSON property order or forbid fields checkout ignores. Every unnecessary constraint makes it harder for the teams to release independently.

For load, start with a specific question: can pricing handle 300 scheduled quote requests per second for two minutes, with a 95th-percentile HTTP duration below 250 ms and fewer than 1% of responses failing the load script’s status-and-value check? This check is narrower than checkout’s validation: it does not verify the response media type or distinguish `1299` from `1299.0` after parsing. The **95th percentile**, or **p95**, marks the point at or below which about 95% of observations fall. These numbers are example acceptance limits, not measured capacity. This workload isolates one route and one SKU so you can diagnose it; it does not represent every request pricing serves.

**Key points**
- A contract specifies observable behavior a consumer actually uses.
- A workload specifies traffic and limits before the test runs.
- Passing one gate gives you no evidence that the other gate passes.

## Run the Contract Against Both Sides

Keep one **fixture**, a saved example with known inputs and outputs, in a form both sides can read. The consumer test serves the fixture from a stub, a small replacement that returns a controlled response. The provider test sends the fixture’s request to the real Spring application and compares the response. These tests should not share a response class: otherwise, a rename can change both sides at compile time and hide the incompatibility you wanted to catch.

```mermaid
flowchart LR
    Fixture["Quote fixture"] --> Stub["HTTP stub"]
    Fixture --> Verify["Provider test"]
    Consumer["Checkout client"] -->|Requests quote| Stub
    Stub -->|Serves fixture response| Consumer
    Verify -->|Sends fixture request| Pricing["Pricing application"]
    Pricing -->|Returns actual response| Verify
```
1. The **Quote fixture** gives the **HTTP stub** the request to accept and the response to serve. It gives the **Provider test** the same request and the expected response.
2. The **Checkout client** **Requests quote** from the **HTTP stub**, exercising the path and method it really sends.
3. The **HTTP stub** **Serves fixture response** to the **Checkout client**, which must turn those bytes into a price checkout can use.
4. The **Provider test** **Sends fixture request** to the **Pricing application**, not to a stub or directly to a Java method.
5. The **Pricing application** **Returns actual response** to the **Provider test**, which checks the status, media type, and required fields.

Use Java 25 and Maven. A minimal `pom.xml` brings in the MVC runtime, Jackson, and the test support:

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
    <artifactId>quotes</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc-test</artifactId>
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

### Make the response observable

Place the application, controller, and client in `src/main/java/com/example/quotes/`. The example uses a fixed price rather than a database so a test can repeat the interaction without setup races or shared mutable data.

```java
package com.example.quotes;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class QuotesApplication {
    public static void main(String[] args) {
        SpringApplication.run(QuotesApplication.class, args);
    }
}
```

```java
package com.example.quotes;

import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class QuoteController {
    @GetMapping(path = "/quotes/{sku}", produces = MediaType.APPLICATION_JSON_VALUE)
    public QuoteView quote(@PathVariable("sku") String sku) {
        if (!"SKU-42".equals(sku)) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
        return new QuoteView(1299, "USD");
    }

    public record QuoteView(int amountInCents, String currency) {} // Keep the wire name.
}
```

This alternative record is a wrong replacement for `QuoteView`. If the controller returns it instead, the Java call still succeeds, but the required JSON field disappears. A test that only checks the controller’s return value is non-null would miss the change.

```java
package com.example.quotes;

public record RenamedQuoteView(int priceInCents, String currency) {} // Changes the JSON key.
```

Checkout owns its own result type. Its client uses a default-configured Jackson mapper in this example: for untyped JSON values, a small integer becomes an `Integer`, but a quoted number or decimal does not. The client rejects those values rather than silently converting them into money. It also ignores fields it does not use.

```java
package com.example.quotes;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;
import tools.jackson.core.JacksonException;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;

public final class QuoteClient {
    private static final TypeReference<Map<String, Object>> FIELDS = new TypeReference<>() {};

    private final URI baseUri;
    private final HttpClient http;
    private final ObjectMapper json;

    public QuoteClient(URI baseUri, HttpClient http, ObjectMapper json) {
        this.baseUri = baseUri;
        this.http = http;
        this.json = json;
    }

    public Quote fetch(String sku) throws IOException, InterruptedException {
        if (!sku.matches("[A-Z0-9-]+")) {
            throw new IllegalArgumentException("Invalid SKU");
        }

        HttpRequest request = HttpRequest.newBuilder(baseUri.resolve("/quotes/" + sku))
                .timeout(Duration.ofSeconds(2))
                .GET()
                .build();
        HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
        String mediaType = response.headers().firstValue("Content-Type").orElse("")
                .split(";", 2)[0].strip();
        if (response.statusCode() != 200 || !"application/json".equalsIgnoreCase(mediaType)) {
            throw new IOException("Unexpected quote response: " + response.statusCode());
        }

        Map<String, Object> fields;
        try {
            fields = json.readValue(response.body(), FIELDS);
        } catch (JacksonException failure) {
            throw new IOException("Invalid quote JSON", failure);
        }
        if (fields == null || !(fields.get("amountInCents") instanceof Integer cents)
                || cents < 0 || !"USD".equals(fields.get("currency"))) {
            throw new IOException("Quote does not contain a usable USD amount");
        }
        return new Quote(cents, "USD");
    }

    public record Quote(int amountInCents, String currency) {}
}
```

### Verify the consumer and the provider independently

Put the interaction in `src/test/resources/contracts/quote-sku-42.json`. This case covers one successful request. If checkout distinguishes an unknown SKU from a service outage, add a separate interaction for that status rather than stretching this fixture to cover both.

```json
{
  "sku": "SKU-42",
  "method": "GET",
  "path": "/quotes/SKU-42",
  "status": 200,
  "mediaType": "application/json",
  "body": {
    "amountInCents": 1299,
    "currency": "USD"
  }
}
```

Place the following three test files in `src/test/java/com/example/quotes/`. The helper loads the fixture, not the provider’s response type.

```java
package com.example.quotes;

import java.io.IOException;
import java.util.Map;
import java.util.Objects;
import tools.jackson.databind.json.JsonMapper;

record QuoteContract(
        String sku, String method, String path, int status,
        String mediaType, Map<String, Object> body) {

    static final JsonMapper JSON = JsonMapper.builder().build();

    static QuoteContract load() throws IOException {
        try (var input = Objects.requireNonNull(
                QuoteContract.class.getResourceAsStream("/contracts/quote-sku-42.json"))) {
            return JSON.readValue(input, QuoteContract.class);
        }
    }
}
```

The consumer test adds `source` to prove that checkout tolerates an addition. The stub rejects a different method, path, or unexpected query string instead of returning the same response for every request.

```java
package com.example.quotes;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.util.LinkedHashMap;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class ConsumerQuoteContractTest {
    @Test
    void checkoutReadsTheQuoteWithAnExtraField() throws IOException, InterruptedException {
        QuoteContract contract = QuoteContract.load();
        var payload = new LinkedHashMap<>(contract.body());
        payload.put("source", "catalog"); // An addition must not break checkout.
        byte[] body = QuoteContract.JSON.writeValueAsBytes(payload);

        HttpServer stub = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        try {
            stub.createContext("/", exchange -> {
                try (exchange) {
                    if (!contract.method().equals(exchange.getRequestMethod())
                            || !contract.path().equals(exchange.getRequestURI().getRawPath())
                            || exchange.getRequestURI().getRawQuery() != null) {
                        exchange.sendResponseHeaders(404, -1);
                        return;
                    }
                    exchange.getResponseHeaders().set("Content-Type", contract.mediaType());
                    exchange.sendResponseHeaders(contract.status(), body.length);
                    exchange.getResponseBody().write(body);
                }
            });
            stub.start();

            try (HttpClient transport = HttpClient.newHttpClient()) {
                URI baseUri = URI.create("http://127.0.0.1:" + stub.getAddress().getPort());
                QuoteClient client = new QuoteClient(baseUri, transport, QuoteContract.JSON);
                assertEquals(new QuoteClient.Quote(1299, "USD"), client.fetch(contract.sku()));
            }
        } finally {
            stub.stop(0);
        }
    }
}
```

The provider test starts a real server on a free port and reads its response as JSON data. It compares the required entries one at a time. Comparing whole maps would reject compatible additions; binding the response to `QuoteView` would couple the check to the implementation it needs to verify.

```java
package com.example.quotes;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import tools.jackson.core.type.TypeReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class ProviderQuoteContractTest {
    private final URI baseUri;

    @Autowired
    ProviderQuoteContractTest(@LocalServerPort int port) {
        this.baseUri = URI.create("http://127.0.0.1:" + port);
    }

    @Test
    void pricingServesTheCheckoutContract() throws IOException, InterruptedException {
        QuoteContract contract = QuoteContract.load();
        HttpRequest request = HttpRequest.newBuilder(baseUri.resolve(contract.path()))
                .timeout(Duration.ofSeconds(2))
                .method(contract.method(), HttpRequest.BodyPublishers.noBody())
                .build();

        try (HttpClient transport = HttpClient.newHttpClient()) {
            var response = transport.send(request, HttpResponse.BodyHandlers.ofString());
            assertEquals(contract.status(), response.statusCode());

            String actualMediaType = response.headers().firstValue("Content-Type").orElse("")
                    .split(";", 2)[0].strip();
            assertTrue(contract.mediaType().equalsIgnoreCase(actualMediaType), actualMediaType);

            Map<String, Object> actual = QuoteContract.JSON.readValue(
                    response.body(), new TypeReference<>() {});
            for (var required : contract.body().entrySet()) {
                assertTrue(actual.containsKey(required.getKey()), required.getKey());
                assertEquals(required.getValue(), actual.get(required.getKey()), required.getKey());
            }
        }
    }
}
```

Run `mvn test`. To see what the test buys you, temporarily make the controller return `RenamedQuoteView` with the same values. The consumer test still passes against the agreed fixture. The provider test fails because the actual response lacks `amountInCents`. Restore the original response before running the load test.

**Key points**
- Run the real consumer against a strict stub and the real provider against the same interaction.
- Assert the parts of the response that matter, including units and types.
- Share the contract, not the provider’s Java response class.

## Under the Hood

The provider test does not call a Spring controller directly. It starts an application, sends bytes over a socket, and receives bytes back. That path is why a change in JSON field names or HTTP response metadata is visible to the test.

### What Spring builds before the request

When the Spring test framework needs a new application context, `@SpringBootTest` uses `SpringApplication` to start it. The context discovers `QuoteController`. During initialization, `RequestMappingHandlerMapping` detects the annotated method and registers a `RequestMappingInfo` associated with a `HandlerMethod`. One describes the request conditions; the other identifies the Java method and its bean. Spring builds this registry once for the context, not once per quote.

Boot creates embedded Tomcat during `onRefresh()`, but the connectors are detached there. The port opens when `WebServerStartStopLifecycle` starts during `finishRefresh()`, after singleton initialization. By the time Spring constructs the test with `@LocalServerPort`, the assigned port is available. Starting on a free port avoids making another test or process give up a fixed port.

```mermaid
sequenceDiagram
    participant Test as Provider test
    participant Tomcat as Tomcat
    participant MVC as Dispatcher
    participant Adapter as Adapter
    participant API as Quote controller
    Test->>Tomcat: GET quote
    Tomcat->>MVC: Dispatch request
    MVC->>Adapter: Handle mapped method
    Adapter->>API: Call quote
    API-->>Adapter: Return QuoteView
    Adapter-->>MVC: Serialize body and return
    MVC-->>Tomcat: Return from servlet
    Tomcat-->>Test: HTTP response
```
1. The **Provider test** sends **GET quote** with `HttpClient.send`. The JUnit thread waits for the response while the request goes over a loopback socket to **Tomcat**.
2. **Tomcat** parses the HTTP request and uses a server request thread to **Dispatch request** to the **Dispatcher**, Spring MVC’s `DispatcherServlet`.
3. The **Dispatcher** enters `doDispatch`, asks its handler mappings for a match, then calls the **Adapter**, a `RequestMappingHandlerAdapter`, to **Handle mapped method**. The registry supplies the method; the adapter knows how to invoke it.
4. The **Adapter** resolves the `sku` argument with `PathVariableMethodArgumentResolver` and calls the **Quote controller** with `SKU-42`. The controller need not parse the URL itself.
5. The **Quote controller** hands back a **QuoteView** with `1299` and `USD`. At this point it has produced a Java object, not JSON.
6. The **Adapter** processes the return through `RequestResponseBodyMethodProcessor`. It selects an `HttpMessageConverter` for the JSON response. Jackson serializes the record components, including the name `amountInCents`, into the servlet response. The **Adapter** then returns to the **Dispatcher** without a view to render.
7. The **Dispatcher** finishes servicing the request and returns control to **Tomcat**.
8. **Tomcat** delivers the **HTTP response** to the **Provider test**. The JDK body handler collects the body as a string; the test decodes it independently and checks the agreed fields.

### What the load generator schedules

The load example uses k6. An **iteration** is one execution of the script’s request function. A **virtual user**, or **VU**, is a worker with its own script execution context that runs one iteration at a time. In this script, one iteration makes exactly one HTTP request. That gives an iteration arrival rate a direct meaning in terms of offered requests.

```mermaid
flowchart LR
    Clock["Arrival schedule"] --> Slot["Scheduled start"]
    Slot --> Free["VU available?"]
    Free -->|Yes| Call["Run one iteration"]
    Free -->|No| Drop["Count a dropped iteration"]
    Call --> Samples["Collect metrics"]
    Drop --> Samples
    Samples --> Gate["Evaluate thresholds"]
```
1. The **Arrival schedule** spaces out each **Scheduled start** at the configured rate; it does not wait for the previous response.
2. At each **Scheduled start**, k6 checks **VU available?** A busy VU cannot start another iteration.
3. If **Yes**, k6 can **Run one iteration**. A VU sends the request, waits for the response or timeout, checks the result, and becomes available again.
4. If **No**, k6 will **Count a dropped iteration**. That scheduled request never reaches pricing; it is not a slow response or a server error.
5. **Run one iteration** contributes request and check samples to **Collect metrics**. **Count a dropped iteration** contributes to the drop counter. You need both to tell whether the test delivered the offered traffic and how the application handled it.
6. k6 uses **Collect metrics** to **Evaluate thresholds**, the pass/fail rules declared in the script. A failed threshold makes the command exit unsuccessfully, so CI can block promotion without reading a chart by hand.

The script configures the arrival executor and allocates its VUs before the measured traffic starts. During the run, slow responses hold VUs longer; they do not move future scheduled starts. That is what lets the test expose a growing backlog. VUs are not Tomcat threads or database connections, and an HTTP connection may be reused across requests. Count work at each layer rather than assuming one worker at the generator maps to one worker at the server.

### See It Yourself

Run the provider test with mapping and dispatch logging. Look for mapping registration during startup and a separate dispatch when the test sends its request. To follow method invocation instead, break at `DispatcherServlet.doDispatch` and `QuoteController.quote` in the same test run.

```bash
mvn -Dtest=ProviderQuoteContractTest \
  -Dlogging.level.org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping=TRACE \
  -Dlogging.level.org.springframework.web.servlet.DispatcherServlet=DEBUG \
  test
```

**Key points**
- Spring registers the route at startup; the servlet dispatches each request at runtime.
- The provider test sees the HTTP response produced by the converter, not the controller’s Java object.
- Scheduled, sent, and usable requests are different counts.

## Apply Load Without Hiding Overload

Choose a traffic model before choosing a VU count. A **closed workload** has a fixed population that waits for each response before sending more work. An **open workload** schedules new arrivals independently of earlier responses. Closed workloads are useful for a fixed pool of callers. They are the wrong model for this gate: new shoppers arrive even while someone else is waiting for a quote.

This script looks like a capacity test, but its offered rate falls as pricing gets slower:

```javascript
import { sleep } from 'k6';
import http from 'k6/http';

export const options = { vus: 30, duration: '2m' };

export default function () {
  http.get(`${__ENV.BASE_URL}/quotes/SKU-42`);
  sleep(1); // Each VU waits for the response, then waits another second.
}
```

Use `constant-arrival-rate` for this gate instead. Save the script as `load/quotes.js`. It targets an environment you operate, checks that a response is usable, and fails if the generator cannot start all scheduled work.

```javascript
import { check } from 'k6';
import http from 'k6/http';

const baseUrl = __ENV.BASE_URL || 'http://127.0.0.1:8080';
http.setResponseCallback(http.expectedStatuses(200));

export const options = {
  scenarios: {
    quotes: {
      executor: 'constant-arrival-rate', // Starts follow the schedule, not completions.
      rate: Number(__ENV.RATE || '300'),
      timeUnit: '1s',
      duration: __ENV.DURATION || '2m',
      preAllocatedVUs: Number(__ENV.VUS || '180'),
      gracefulStop: '5s',
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<250'],
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    dropped_iterations: ['count==0'],
  },
};

export default function () {
  const response = http.get(`${baseUrl}/quotes/SKU-42`, {
    redirects: 0,
    timeout: '2s',
  });

  let quote = null;
  if (response.status === 200) {
    try {
      quote = response.json();
    } catch {
      quote = null;
    }
  }

  check(response, {
    'usable quote': (result) =>
      result.status === 200 &&
      quote !== null &&
      quote.amountInCents === 1299 &&
      quote.currency === 'USD',
  });
}
```

Start the demo with `mvn spring-boot:run`. In another terminal, run a short **smoke test**, a low-load check that the generator can reach the endpoint and recognize its response. Then run the target rate. Keep the acceptance run’s rate, duration, and VU budget in version control; overrides are useful for diagnosis, not for making the gate easier to pass.

```bash
BASE_URL=http://127.0.0.1:8080 RATE=10 DURATION=15s k6 run load/quotes.js
BASE_URL=http://127.0.0.1:8080 RATE=300 DURATION=2m VUS=180 k6 run load/quotes.js
```

The HTTP duration metric covers sending the request, waiting, and receiving the response; it does not include establishing the connection. The status threshold counts failures such as timeouts and unexpected statuses. The **usable quote** check also fails a `200` with the wrong body. It records one verdict per iteration, so a correct status cannot offset a wrong price. Fast error responses can make p95 look better, which is why the gates must pass together.

### Diagnose the queue before changing a limit

A **queue** forms when work arrives faster than a resource can serve it. This demo has no database. A production pricing service might use a **connection pool**, a bounded set of reusable connections to a price store. Moving the queue from one resource to another can change the symptom without raising capacity.

```mermaid
flowchart LR
    Arrival["Quote arrivals"] --> Web["Server request workers"]
    Web --> Pool["Price connection pool"]
    Pool -->|Connection free| Store["Price store"]
    Store -->|Contract-valid response before caller deadline| Good["Usable response"]
    Store -->|Caller deadline missed or response invalid| Failed["Timeout or error"]
    Pool -->|Wait exceeds limit| Failed["Timeout or error"]
```
1. **Quote arrivals** reach **Server request workers**. When requests arrive faster than workers become available, waiting can begin before the controller even runs.
2. In the database-backed service, **Server request workers** ask the **Price connection pool** for a connection. Workers can remain occupied while waiting for a resource that has its own smaller limit.
3. When a **Connection free** branch is available, the request uses the **Price store**. It still depends on how quickly the store can answer.
4. If the **Price store** sends a **Contract-valid response before caller deadline**, the result is a **Usable response**. If the **Caller deadline missed or response invalid**, the request ends in a **Timeout or error** even though the store answered.
5. If the pool **Wait exceeds limit**, the request ends in a **Timeout or error** rather than returning the expected price. Compare pool wait and server timing to locate the delay.

Budget generator capacity as well. At a steady 300 iterations per second with a hypothetical *mean* iteration time of 100 ms, about 30 VUs would be busy on average: rate times mean time in flight. That is not a safe allocation by itself. Variability needs headroom, and if requests mostly wait for the two-second timeout, the same arrival rate would require roughly 600 VUs just to keep starting work. With 180 VUs, the gate will report drops instead of quietly judging a lower offered rate. Check generator CPU and network capacity as well as application timing before attributing drops to the server.

For a release run, use a separate generator and a production-like target. Decide whether you are testing a cold start or steady state. For steady state, warm the same service instance with representative traffic before collecting the timed results. Use more than one SKU when cache behavior matters: hitting a single cached price can leave the store almost idle. Keep the request mix, data, and resource limits comparable between the baseline and candidate.

**Key points**
- Choose open or closed load based on how callers actually arrive.
- Gate on latency, usable responses, and dropped work together.
- Find where requests wait before increasing workers or connections.

## What Contract and Load Testing Is NOT

```mermaid
flowchart LR
    Question["Unanswered question"] -->|Whole purchase works| Journey["End-to-end test"]
    Question -->|One method got slower| Benchmark["Microbenchmark"]
    Question -->|Service survives a rollout| Rollout["Production monitoring"]
```
1. If the **Unanswered question** is whether the **Whole purchase works**, use an **End-to-end test** through checkout, pricing, and the systems needed to finish the purchase.
2. If the question is whether **One method got slower**, use a **Microbenchmark** that isolates the method from HTTP and unrelated waiting.
3. If the question is whether the **Service survives a rollout**, use **Production monitoring** to watch actual traffic and decide whether deployment should continue.

### Not an end-to-end purchase test

An **end-to-end test** follows a business action across the systems it needs. The quote interaction can pass while checkout charges a stale quote or shows the wrong total after a discount. Keep a small number of purchase-flow checks for those outcomes. Do not duplicate every field-level contract case in the most expensive test suite.

### Not a Java microbenchmark

A **microbenchmark** measures a small unit of work under controlled conditions. Use JMH to compare two implementations of a pricing calculation when that calculation is the question. Use a service load test when socket I/O, request workers, queues, and dependencies are part of the question. A faster calculation alone says little about an endpoint dominated by connection-pool waits.

### Not a guarantee about production

A load result applies to the tested workload, test data, and environment. It does not guarantee behavior during a cold rollout, a dependency failure, or an unusual traffic mix. Deploy to a limited share of real traffic first and watch errors and latency there. Do not add more test traffic to a struggling deployment just because the staging gate failed to reproduce the issue.

**Key points**
- Test the whole business outcome separately from an interface.
- Measure a method with a microbenchmark and a service with a workload.
- Treat a passing rehearsal as release evidence, not a production guarantee.

## Putting It All Together

For independent deployments, check the provider candidate against contracts from every checkout version that still sends traffic. A **contract broker** is a service that stores versioned contracts and their verification results. It helps when teams release from separate repositories. The shared fixture in this lesson is enough to see the mechanism, but an editable file on a branch is not evidence that a specific provider build supports a specific deployed consumer.

```mermaid
flowchart LR
    Live["Active checkout contracts"] --> Verify["Verify pricing candidate"]
    Verify -->|Pass| Load["Run the quote workload"]
    Verify -->|Fail| Hold["Hold promotion"]
    Load -->|Pass| Rollout["Limited rollout"]
    Load -->|Fail| Hold
    Rollout -->|Healthy signals| Expand["Expand rollout"]
    Rollout -->|Unhealthy signals| Hold
```
1. **Active checkout contracts** supply the compatibility requirements to **Verify pricing candidate**. Include older versions that still receive traffic.
2. If verification is a **Pass**, **Run the quote workload** against that same build. If it is a **Fail**, **Hold promotion**; no load result can make an incompatible response safe to deploy.
3. If the workload is a **Pass**, begin a **Limited rollout**. If it is a **Fail**, **Hold promotion** and use the request, drop, and resource measurements to investigate.
4. During the **Limited rollout**, **Healthy signals** let you **Expand rollout**. **Unhealthy signals** mean **Hold promotion**; stop expanding and decide whether to roll back.

For the field rename, keep `amountInCents` while old checkout versions need it. If there is a reason to introduce `priceInCents`, add it alongside the old field and verify both consumer versions. Remove the old field only after the last consumer that needs it no longer sends traffic. Run the load gate on the response shape you will actually deploy, not the smaller shape you hope to serve after migration.

Record the build identifier, verified contract revisions, workload settings, environment, and result together. If the contract fails, start with the request or response difference. If the load gate fails, start by asking whether the generator delivered the rate, then find where work waited or failed. That separation turns two red checks into two different, actionable diagnoses.

**Key points**
- Verify against the consumer versions that actually send traffic.
- Run load against the same provider build that passed compatibility checks.
- Expand production traffic only while real service signals stay healthy.
