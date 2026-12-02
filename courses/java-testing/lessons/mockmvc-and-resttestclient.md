# MockMvc and RestTestClient

Your parcel API has a test that calls `ParcelController.get("PK-42", "west")` and checks that the returned parcel is ready for pickup. The test passes. A mobile client calls `/api/parcels/PK-42?depot=west` and gets a `404`. Both results are correct: the Java method works, but the application no longer maps that URL to it.

You replace the direct call with a MockMvc test. It gives Spring MVC a request with the same method, path, query parameter, and headers the mobile client sends. The test now catches the broken route. It also catches a change to the JSON field name, because it checks what Spring writes to the response instead of inspecting the Java object.

Later, the team makes the app available under `/shipping`. The MockMvc test still passes. It never started an HTTP server or asked one to route a request under that prefix. You add a RestTestClient test that starts the application on an available local port and calls `/shipping/api/parcels/PK-42?depot=west`.

Most cases stay with MockMvc: missing parameters, unknown parcels, and the response body. One test crosses the network boundary to check the deployed path *inside the application server*. It still does not claim to test the reverse proxy that sits in front of the production app.

**MockMvc exercises Spring MVC with simulated servlet requests, while RestTestClient gives you an HTTP-style test API that can use either MockMvc or a running HTTP server.**

## Choose the Boundary Before the API

A *test boundary* is the line beyond which you replace a component or leave it out. For `GET /api/parcels/PK-42`, the boundary might include Spring MVC and a replacement for the parcel lookup. Or it might include the embedded server as well. Decide which failure the test must catch before you choose how to send the request.

The *Servlet API* is the Java interface between a server and a servlet application. It exposes requests, responses, and filters. A *filter* can inspect a request before the application handles it and can reject it without calling the controller. MockMvc uses simulated servlet requests and responses; it does not launch a server, parse bytes from a network connection, or bind a port.

RestTestClient is a synchronous test client with a request-building API followed by response assertions. Its name does not tell you whether it uses the network. A RestTestClient bound to MockMvc has the same transport boundary as MockMvc. RestTestClient bound to a server sends a request to an HTTP address. The *transport* is how the request reaches the application; the assertion API is how you inspect the result.

```mermaid
flowchart TD
    Q["What must fail if it breaks?"] --> M["MVC behavior"]
    Q --> S["Server behavior"]
    M --> A["MockMvc or MVC-bound RestTestClient"]
    S --> B["Server-bound RestTestClient"]
```

1. Start with “What must fail if it breaks?” Name something observable, such as a route, a JSON field, or a server path prefix.
2. Choose “MVC behavior” when the failure is in routing, request conversion, controller execution, or response writing.
3. Use “MockMvc or MVC-bound RestTestClient” to run that behavior without an HTTP listener. Pick the assertion API that makes the test clearest.
4. Choose “Server behavior” when the listener, the server’s interpretation of the request, or a server setting matters.
5. Use “Server-bound RestTestClient” to send HTTP to the listener and check the response returned across that boundary.

There is a second choice: how much application configuration to load. A Spring Boot *test slice* loads a selected part of the application. A web MVC slice can load a controller, its MVC infrastructure, and relevant web components without loading a production database. A full application context loads the application’s normal configuration, subject to test overrides. An *application context* is Spring’s container for managed objects and their configuration.

These choices are independent. You can use MockMvc with a full application context when the question is whether your real MVC configuration works together, but you do not need a server. Running a server does not, in turn, guarantee real dependencies. A server-bound test with a fake parcel lookup still cannot prove that the production database query works.

**Key points**
- Choose the transport based on the failure the test must catch.
- Choose the context based on the application components that must participate.
- RestTestClient’s binding, not its fluent API, tells you whether it sends real HTTP.

## Test One Endpoint at Two Boundaries

The application below exposes `GET /api/parcels/{trackingId}`. It requires a `depot` query parameter, returns JSON for a parcel at that depot, and returns `404` when there is no match. The path variable comes from the URL path; the query parameter comes after `?`. Using both gives the tests two distinct inputs to verify.

Use `spring-boot-starter-webmvc` and the test-scoped `spring-boot-starter-webmvc-test` with Spring Boot’s dependency management. The example has no Spring Security dependency. In an app that has one, a request can be rejected by a security filter before it reaches MVC; that is part of the boundary, not a reason to disable every filter.

```mermaid
flowchart LR
    R["GET parcel with depot"] --> C["ParcelController"]
    C --> L["ParcelLookup"]
    L -->|match| J["200 JSON"]
    L -->|no match| N["404 without a body"]
```

1. “GET parcel with depot” is a `GET` request to `/api/parcels/PK-42?depot=west`.
2. `ParcelController` receives the tracking ID and depot after MVC resolves the two request arguments.
3. `ParcelLookup` matches both values. The controller delegates the lookup rather than storing parcel data itself.
4. On a match, the controller selects “200 JSON.” MVC writes the parcel as a response body.
5. With no match, the controller selects “404 without a body.” There is no parcel object for MVC to write.

Put each public top-level type in its matching file. The package-private `ParcelLookup` and `ParcelView` can live alongside `ParcelApplication`; the test classes use the same package.

```java
package com.example.parcels;

import java.util.Optional;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class ParcelApplication {

    public static void main(String[] args) {
        SpringApplication.run(ParcelApplication.class, args);
    }

    @Bean
    ParcelLookup parcelLookup() {
        return (trackingId, depot) -> {
            if ("PK-42".equals(trackingId) && "west".equals(depot)) {
                return Optional.of(new ParcelView(trackingId, "READY"));
            }
            return Optional.empty();
        };
    }
}

interface ParcelLookup {

    Optional<ParcelView> find(String trackingId, String depot);
}

record ParcelView(String trackingId, String status) {}
```

```java
package com.example.parcels;

import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ParcelController {

    private final ParcelLookup lookup;

    public ParcelController(ParcelLookup lookup) {
        this.lookup = lookup;
    }

    @GetMapping(path = "/api/parcels/{trackingId}",
            produces = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<ParcelView> get(
            @PathVariable("trackingId") String trackingId,
            @RequestParam("depot") String depot) {
        return ResponseEntity.of(lookup.find(trackingId, depot));
    }
}
```

### MockMvc: Test the Route and the Representation

`@WebMvcTest(ParcelController.class)` selects the controller for a web slice. `@MockitoBean` supplies a Mockito mock as a Spring bean, so the controller’s constructor gets the replacement. A *stub* is the answer you configure that mock to return for a particular call. Here the successful stub accepts exactly `"PK-42"` and `"west"`; a test that sends the wrong depot cannot get the success response by accident.

`MockMvcTester` is the AssertJ-style assertion API backed by MockMvc. `JsonPath` is a way to select a value in a JSON document; `$.trackingId` selects the top-level `trackingId` field. Check the JSON your callers see, not just the class your controller returns.

```java
package com.example.parcels;

import java.util.Optional;

import org.junit.jupiter.api.Test;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.http.MediaType;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.BDDMockito.given;
import static org.mockito.Mockito.verifyNoInteractions;

@WebMvcTest(ParcelController.class)
class ParcelMvcTest {

    private final MockMvcTester mvc;

    @MockitoBean
    private ParcelLookup lookup;

    @Autowired
    ParcelMvcTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void returnsThePublicParcelRepresentation() {
        given(lookup.find("PK-42", "west"))
                .willReturn(Optional.of(new ParcelView("PK-42", "READY")));

        var result = mvc.get().uri("/api/parcels/{id}", "PK-42")
                .param("depot", "west")
                .accept(MediaType.APPLICATION_JSON)
                .exchange();

        assertThat(result).hasStatusOk();
        assertThat(result).bodyJson().extractingPath("$.trackingId")
                .isEqualTo("PK-42");
        assertThat(result).bodyJson().extractingPath("$.status")
                .isEqualTo("READY");
    }

    @Test
    void rejectsAMissingDepotBeforeCallingTheLookup() {
        var result = mvc.get().uri("/api/parcels/{id}", "PK-42")
                .accept(MediaType.APPLICATION_JSON)
                .exchange(); // No depot parameter: MVC must reject the request.

        assertThat(result).hasStatus(400);
        verifyNoInteractions(lookup);
    }

    @Test
    void returnsNotFoundForAnUnknownParcel() {
        given(lookup.find("PK-00", "west")).willReturn(Optional.empty());

        var result = mvc.get().uri("/api/parcels/{id}", "PK-00")
                .param("depot", "west")
                .exchange();

        assertThat(result).hasStatus(404);
    }
}
```

The no-interaction check serves a specific purpose: it distinguishes MVC rejecting an invalid request from the controller calling a dependency and later producing a bad-request response. You do not need a Mockito verification after every assertion. The successful response already depends on the lookup receiving the correct arguments.

### RestTestClient: Cross the Server Boundary

In `src/main/resources/application.yml`, configure the *context path*: the URL prefix under which the servlet application is mounted. The controller mapping remains `/api/parcels/{trackingId}`; requests to the running application start with `/shipping`.

```yaml
server:
  servlet:
    context-path: /shipping
```

`@SpringBootTest(webEnvironment = RANDOM_PORT)` starts a real server on a port chosen at startup. Spring Boot exposes the selected port through `@LocalServerPort`. Bind RestTestClient explicitly to that address so the test shows exactly what it exercises. In this example, the test uses the normal in-memory lookup bean rather than the mock from the web slice.

```java
package com.example.parcels;

import org.junit.jupiter.api.Test;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.client.RestTestClient;

@SpringBootTest(
        classes = ParcelApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class ParcelHttpTest {

    private final RestTestClient client;

    @Autowired
    ParcelHttpTest(@LocalServerPort int port) {
        this.client = RestTestClient.bindToServer()
                .baseUrl("http://localhost:" + port)
                .build();
    }

    @Test
    void servesParcelsUnderTheConfiguredContextPath() {
        client.get()
                .uri("/shipping/api/parcels/PK-42?depot=west")
                .accept(MediaType.APPLICATION_JSON)
                .exchange()
                .expectStatus().isOk()
                .expectHeader().contentTypeCompatibleWith(MediaType.APPLICATION_JSON)
                .expectBody()
                .jsonPath("$.trackingId").isEqualTo("PK-42")
                .jsonPath("$.status").isEqualTo("READY");
    }
}
```

The literal `/shipping` belongs in the assertion setup. If the public URL is a contract, reading its expected prefix from the same configuration that supplies the actual prefix would let a mistaken change update both sides of the test. The port is different: it is assigned for this test run and is not part of the contract.

**Key points**
- Assert on the status and JSON fields that clients depend on.
- Use a web slice for input and output cases that do not need a listener.
- Use a random port and a server-bound client when the server configuration is under test.

## Under the Hood

Spring builds the application context before a test sends its first request. In the slice, Boot configures Spring MVC for the selected controller, and Spring Framework’s TestContext support processes `@MockitoBean` to replace `ParcelLookup` with a mock. MockMvc is built around a `TestDispatcherServlet`, a test-specific subclass of MVC’s `DispatcherServlet`. A *dispatcher* chooses which application handler should receive a request. A *handler* in this example is the annotated controller method.

The routing table is also built before the request. `RequestMappingHandlerMapping` discovers controller mappings during initialization and registers mapping conditions, including the HTTP method and path pattern, with their `HandlerMethod` values. A `HandlerMethod` identifies a bean and the Java method to invoke. Spring does not scan all controllers anew when `PK-42` arrives.

In the running-server test, the application initializes the same kinds of MVC routing components. With the default embedded Tomcat, Boot creates the server during context refresh but does not yet open the application port. `WebServerStartStopLifecycle` starts the server during `finishRefresh()`, after singleton creation. `@LocalServerPort` gives the test the resulting port, not the requested value `0` that denotes automatic selection.

```mermaid
sequenceDiagram
    participant T as MockMvc
    participant D as DispatcherServlet
    participant M as HandlerMapping
    participant A as HandlerAdapter
    participant C as ParcelController
    T->>D: Dispatch mock request
    D->>M: Find matching handler
    M-->>D: Return handler chain
    D->>A: Handle the request
    A->>C: Call get with arguments
    C-->>A: Return ResponseEntity
    A-->>D: Response is written
    D-->>T: Finish dispatch
```

1. `MockMvc` turns the request specification into a `MockHttpServletRequest` and creates a `MockHttpServletResponse`. Its simulated filter chain runs the filters configured for the test, then dispatches to the `TestDispatcherServlet`. The diagram calls its MVC role `DispatcherServlet`.
2. `DispatcherServlet` asks its `HandlerMapping` objects to find a match. For this annotated controller the relevant mapping is `RequestMappingHandlerMapping`; it evaluates the request path, method, and other mapping conditions.
3. `HandlerMapping` returns a `HandlerExecutionChain`, which holds the selected handler and any matching MVC interceptors. An *interceptor* runs around handler execution inside MVC, unlike a servlet filter, which wraps the servlet.
4. `DispatcherServlet` selects a `HandlerAdapter` that supports that handler and asks it to handle the request. The adapter is `RequestMappingHandlerAdapter`; the dispatcher does not need to know how to turn annotations into Java arguments.
5. `HandlerAdapter` uses argument resolvers, including `PathVariableMethodArgumentResolver` and `RequestParamMethodArgumentResolver`, to obtain `"PK-42"` and `"west"`. A `ServletInvocableHandlerMethod` invokes `ParcelController.get` with those resolved arguments.
6. `ParcelController` calls `ParcelLookup`, then returns a `ResponseEntity` carrying the status and, on success, the parcel body. It does not serialize the record.
7. `HandlerAdapter` uses `HttpEntityMethodProcessor` to handle the `ResponseEntity`. For the successful JSON response, an MVC HTTP message converter backed by Jackson writes JSON to the servlet response. The response is handled directly; no view needs rendering.
8. `DispatcherServlet` finishes the dispatch. `MockMvc` makes the captured status, headers, and body available to the test, and `MockMvcTester` asserts against that result.

The missing-depot test takes a different path at step five. `RequestParamMethodArgumentResolver` detects the absent required parameter and raises `MissingServletRequestParameterException` before the controller runs. `DispatcherServlet` delegates exception handling to configured `HandlerExceptionResolver` instances. In this application, `DefaultHandlerExceptionResolver` handles this case as a `400`. Application exception handlers can change the response, so do not assume the default error body is your API contract.

In the MockMvc example, the dispatch is synchronous and runs on the test thread. The request and response are Java objects, not bytes sent through a socket. This makes tests quick to execute and easy to inspect, but skips the network and embedded server. It also means a synchronous controller can see thread-bound state from the test that it would not see on a server request thread.

`RestTestClient.bindToServer()` instead uses an HTTP client to send the request to the live port. Tomcat receives it, parses it, and identifies the servlet application from the `/shipping` context path. It runs the servlet filter chain and dispatches to the real `DispatcherServlet` on a server request thread, separate from the JUnit thread waiting for the response. Inside MVC, the request follows the same mapping, argument resolution, and conversion steps. Tomcat sends the response across the connection, and RestTestClient asserts on what it receives. If the context path is wrong, the request can fail before the parcel controller’s MVC mapping is even considered.

### See It Yourself

Add this temporarily to the application’s `application.yml`. Spring’s mapping and dispatcher logs help you distinguish the routing table built at startup from the handler selected during a request.

```yaml
logging:
  level:
    org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping: TRACE
    org.springframework.web.servlet.DispatcherServlet: DEBUG
    org.springframework.test.web.servlet.TestDispatcherServlet: DEBUG
```

Set a breakpoint in `ParcelController.get` and run the successful slice test, the missing-depot test, and then the server test. The first hits it on the test thread. The second never hits it. The third hits it on a server thread. To see where the missing parameter becomes an error, break in `RequestParamMethodArgumentResolver.handleMissingValue` instead.

**Key points**
- Spring registers route mappings at startup and matches against them at request time.
- MockMvc runs MVC dispatch with simulated servlet objects; server-bound RestTestClient crosses a socket first.
- Argument resolution can fail before the controller or its dependencies are called.

## Keep Tests Honest Under Production Conditions

A boundary test is useful when the failures it catches are clear and the failures it cannot catch are not mistaken for guarantees. Two common mistakes are treating an HTTP-shaped API as proof of network I/O and treating a test’s cleanup transaction as if it covers a server request.

```mermaid
flowchart TD
    R["A request test passes locally"] --> W["Need to verify server wiring"]
    R --> D["Need to verify committed data"]
    W --> H["Send HTTP to the random port"]
    D --> C["Commit setup before the request"]
    C --> X["Clean up explicitly after the request"]
```

1. “A request test passes locally” is a result for the boundary used in that test, not for every deployment layer.
2. Follow “Need to verify server wiring” if you care about how the live server receives the request, including the context path used here.
3. “Send HTTP to the random port” makes the request reach the embedded server without making parallel tests compete for a fixed port.
4. Follow “Need to verify committed data” if the handler reads or writes a database on its own server thread.
5. “Commit setup before the request” makes fixture rows visible to the server transaction under ordinary committed-read behavior.
6. “Clean up explicitly after the request” removes data that a rollback on the test thread cannot undo.

### The Client Name Is Not the Transport

This is the wrong test **if the requirement is to check that the server mounts the application at `/shipping`**. It is otherwise a valid way to write MVC assertions with RestTestClient. `bindTo(mockMvc)` builds the client around an existing MockMvc instance; adding a base URL or a plausible path does not create a socket.

```java
package com.example.parcels;

import java.util.Optional;

import org.junit.jupiter.api.Test;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.client.RestTestClient;

import static org.mockito.BDDMockito.given;

@WebMvcTest(ParcelController.class)
class ParcelMvcBoundClientTest {

    private final RestTestClient client;

    @MockitoBean
    private ParcelLookup lookup;

    @Autowired
    ParcelMvcBoundClientTest(MockMvc mockMvc) {
        this.client = RestTestClient.bindTo(mockMvc).build(); // No HTTP listener.
    }

    @Test
    void checksMvcRoutingButNotTheServerMount() {
        given(lookup.find("PK-42", "west"))
                .willReturn(Optional.of(new ParcelView("PK-42", "READY")));

        client.get().uri("/api/parcels/PK-42?depot=west")
                .exchange()
                .expectStatus().isOk();
    }
}
```

The right version for the server requirement is `ParcelHttpTest`: `bindToServer()`, the injected port, and an explicit request to `/shipping/api/parcels/PK-42`. Keep the mock-bound version only if it is buying you a separate MVC assertion. Running both versions for every input is duplication unless the server can change how that input is interpreted.

### A Test Rollback Stops at the Test Thread

A database *transaction* groups work that is committed or rolled back as a unit. Spring’s ordinary test-managed transactions bind transaction state to the test thread. Consider a later version of this course application with a JDBC or JPA lookup. The following fragment is the wrong setup for a live HTTP test when the test is itself `@Transactional` and the application uses the same database:

```java
// Inside a transactional test: the server cannot read this uncommitted fixture.
jdbc.update("insert into parcel (tracking_id, depot, status) values (?, ?, ?)",
        "PK-43", "west", "READY");
client.get().uri("/shipping/api/parcels/PK-43?depot=west")
        .exchange()
        .expectStatus().isOk();
```

The following fragment illustrates the alternative for that database-backed version. `fixtures` is a Spring `TransactionTemplate` configured with the application’s transaction manager. Run the test without a surrounding test transaction, so each `executeWithoutResult` call finishes its own transaction before returning. `jdbc` is a `JdbcTemplate` backed by the same data source. These are method-body fragments for the database-backed extension, not additional classes needed by the in-memory example.

```java
fixtures.executeWithoutResult(transaction -> jdbc.update(
        "insert into parcel (tracking_id, depot, status) values (?, ?, ?)",
        trackingId, "west", "READY")); // Commit before the server reads.
try {
    client.get().uri("/shipping/api/parcels/{id}?depot=west", trackingId)
            .exchange()
            .expectStatus().isOk();
} finally {
    fixtures.executeWithoutResult(transaction -> jdbc.update(
            "delete from parcel where tracking_id = ?", trackingId));
}
```

Use a unique tracking ID per test and scope each test’s updates and cleanup to its own rows. A server write can also commit independently of a test transaction. Rolling back the test may therefore both hide the fixture from the request and leave data written by the request behind. Synchronous MockMvc does not have this thread boundary, which is exactly why it can miss this class of mistake.

A live server costs more than a simulated dispatch: it starts a listener, allocates server resources, and includes an HTTP round trip. Reusing the same test configuration lets Spring reuse the context where possible. Starting extra contexts just to vary input strings adds startup cost without improving coverage.

Finally, neither a fast MockMvc test nor a single localhost HTTP test tells you how the service behaves under load. A production request can wait for a server worker or a database connection. A real server test can hang waiting for a response if a dependency stops responding. Keep timeouts bounded in the client or test setup and treat a timeout as a failure to investigate, not a reason to retry a deterministic test until it turns green.

**Key points**
- Check what `RestTestClient` is bound to before drawing conclusions about the server.
- A test-thread rollback does not isolate work done on a server thread.
- Spend live-server tests on failures that require a live server to reproduce.

## What MockMvc and RestTestClient Is NOT

```mermaid
flowchart TD
    P["Passing endpoint test"] --> S["Not a security verdict"]
    P --> G["Not a deployment verdict"]
    P --> L["Not a capacity verdict"]
```

1. “Passing endpoint test” means the assertions held with the configuration, inputs, and boundary the test actually used.
2. “Not a security verdict” means a success response does not show that an unauthorized caller would be rejected.
3. “Not a deployment verdict” means a localhost server does not exercise a production proxy or its routing rules.
4. “Not a capacity verdict” means completing this request says nothing about the queueing and resource contention of many concurrent requests.

### Not a Security Test by Default

A normal success case tells you what an allowed request gets. It does not show that the right users are allowed or that the wrong users are denied. If filters are disabled in the test, the test cannot make claims about those filters. When access rules are the subject, keep the real filter chain in the boundary and name the identity or lack of identity the request represents.

### Not a Test of Your Production Route

The server test proves the embedded server serves `/shipping/api/parcels/PK-42` on its own port. A reverse proxy is an intermediary that accepts requests before forwarding them to your app. It may strip a path prefix, rewrite headers, or terminate TLS. None of that is present in this test. A proxy changing `/public/shipping` to the wrong upstream path can break production while both test classes remain green.

### Not a Load Test

One request sees no representative competition for workers, connections, or CPU. A hundred JUnit methods running in parallel are not a controlled workload either: they mix application behavior with the test runner’s scheduling. Use these tools to assert correctness at a boundary. Measure capacity separately with a workload that controls concurrency and records failures as well as latency.

**Key points**
- A green test supports only the claim its setup and assertions cover.
- Keep security rules, deployment routing, and capacity as separate test questions.

## Putting It All Together

Start with the caller’s experience: “A request for `PK-42` at the west depot returns JSON with status `READY`.” Write that as a named MVC test. Then add the failure cases that exercise materially different behavior: no `depot` is rejected before lookup; an unknown parcel reaches the lookup and returns `404`. Those cases do not need a listener because MVC makes the relevant decisions.

```mermaid
flowchart LR
    C["Caller-visible behavior"] --> V["MVC request and response tests"]
    V --> G["Identify the remaining boundary gap"]
    G --> H["One live HTTP test for the context path"]
    H --> O["Separate checks for deployment and load"]
```

1. “Caller-visible behavior” names the contract in HTTP terms: method, URL, required inputs, status, and relevant body fields.
2. “MVC request and response tests” run each important branch through mapping, argument resolution, and response writing.
3. “Identify the remaining boundary gap” asks what could still be broken with all those tests green. Here it is the server’s context path.
4. “One live HTTP test for the context path” sends the public application path to the embedded server and requires the expected response.
5. “Separate checks for deployment and load” keeps the proxy path and production capacity out of the claims made by a localhost test.

Review failures in the same order as the request travels. A `400` with no lookup interaction points to argument resolution. A `404` can come from the server not finding the application, MVC not finding a route, or the controller not finding a parcel. A `200` with a failing JSON assertion points you toward the representation rather than the route. The status starts the investigation; the boundary and the test setup tell you where to look next.

For a Maven project containing these tests, run the MVC cases first, then the server case. This lets you separate a controller or representation regression from a listener or server-configuration problem before you run the broader suite.

```bash
mvn -Dtest=ParcelMvcTest test
mvn -Dtest=ParcelHttpTest test
mvn test
```

When a new defect appears, add a regression at the smallest boundary that can actually fail for that defect. A renamed JSON field belongs in MVC coverage. A bad server prefix belongs in the live test. A proxy rewrite belongs in a test that sends a request through that proxy. That distinction is what keeps the suite useful as it grows.

**Key points**
- Test most endpoint behavior through MVC and reserve live HTTP for server-specific claims.
- Use the observed response and the test boundary together to locate a failure.
- Add each regression at the smallest boundary that would have caught it.
