# ProblemDetail and Global Exception Handling

A checkout screen asks `GET /orders/742` for an order that no longer exists. The server returns `500 Internal Server Error`. The screen says “Try again,” and the customer does. Nothing changes: the order is still missing.

The next release returns `404 Not Found`, but the body is a plain sentence. The checkout team starts checking for the words “order not found.” A copy edit the following week breaks that check without changing the HTTP status.

You fix both problems at the same boundary. The code that looks up an order reports what went wrong. One place in the web layer turns that failure into a `404` with a JSON body whose identifier stays stable even when the wording changes.

Now the checkout screen can stop retrying and show the customer a link back to their orders. The server still treats an unexpected failure as a `500`, and the client can tell the difference without reading a Java exception or parsing a sentence.

**`ProblemDetail` is Spring’s representation of an RFC 9457 HTTP error body, and global exception handling is the practice of mapping failures from multiple controllers to HTTP responses in one place.**

## Give Clients a Stable Error Contract

Start with the decision the checkout screen has to make. A `404` tells it that the requested resource was not found. It does not tell it whether an order lookup failed or whether the client called a URL that the server does not serve. If those cases lead to different actions, the client needs a more specific identifier than the status alone.

A *problem type* identifies a kind of failure. RFC 9457 represents it as a URI reference, such as `https://api.example.com/problems/order-not-found`. The client uses the resolved URI as the identifier; resolving a relative reference does not require fetching it. If you use an HTTPS URI in a real API, serving documentation there is useful. The example uses a reserved domain as a placeholder.

```mermaid
flowchart TD
    Response["HTTP response"] --> Status["HTTP status"]
    Response --> Body["Problem JSON"]
    Body --> Type["Problem type"]
    Body --> Text["Human-readable text"]
    Status --> Client["Checkout decision"]
    Type --> Client
    Text --> Display["Customer message"]
```

1. **HTTP response** contains an **HTTP status** and, for this error, a **Problem JSON** body. They travel together but serve different purposes.
2. **Problem JSON** contains a **Problem type** and **Human-readable text**. Keeping the identifier separate from the wording lets you improve the explanation without changing the contract.
3. **HTTP status** gives the **Checkout decision** its broad category. A `404` is not the same failure as a `503`, which means the service is temporarily unavailable.
4. **Problem type** makes the **Checkout decision** specific. The checkout screen recognizes `order-not-found` and offers a way back to the order list.
5. **Human-readable text** can inform the **Customer message** if your API promises that the text is safe for display. A client can also supply its own copy.

Here is the response for the missing order. `Content-Type` names the format of the response body. The example shows the fields in teaching order; JSON property order is not part of the contract.

```http
HTTP/1.1 404 Not Found
Content-Type: application/problem+json

{
  "type": "https://api.example.com/problems/order-not-found",
  "title": "Order not found",
  "status": 404,
  "detail": "No order exists with ID 742.",
  "instance": "/orders/742",
  "orderId": 742
}
```

`title` is a short summary of the problem type. `detail` explains this particular occurrence. `instance` identifies the occurrence; here it gives the request path, so it is not a unique incident ID. `status` repeats the HTTP status in the body. A client receiving an HTTP response should use the actual HTTP status for HTTP behavior, and the server should keep the two values aligned.

`orderId` is an *extension member*: an additional field defined by this API, not by RFC 9457. Add one when it saves the client from parsing prose or making another request. Once clients rely on the field, its name and value type are part of your contract. A client should ignore extension members it does not recognize.

If a client sees a problem type it does not know, it should fall back to status-based behavior. Spring’s built-in problems may use `about:blank`, the standard type for a problem with no semantics beyond the HTTP status. Not every error needs an application-specific type. Create one when a caller can use the distinction.

**Key points**
- The HTTP status gives the broad outcome; `type` identifies a specific kind of failure.
- Clients should not branch on `title` or `detail`.
- Publish extension members only when you are prepared to support them as API fields.

## Map an Exception Once

Suppose both `GET /orders/{id}` and a future endpoint for an order’s receipt need to look up an order. Each endpoint could catch a missing-order exception and build a response. That works until one endpoint uses a different type URI or forgets to set the status. Return the HTTP error from one shared mapper instead.

An *exception* is a Java object that reports a failure and interrupts the normal return path. The lookup code here throws `OrderNotFoundException`, which describes the business failure without depending on Spring MVC. Spring MVC is Spring’s servlet-based web framework. A *controller* is the class whose methods it calls to handle HTTP requests.

```mermaid
flowchart LR
    Request["GET /orders/742"] --> Controller["OrderController"]
    Controller --> Lookup["OrderLookup"]
    Lookup -->|found| Order["Order"]
    Order --> Success["200 response"]
    Lookup -->|missing| Exception["OrderNotFoundException"]
    Exception --> Advice["OrderProblemAdvice"]
    Advice --> Problem["404 problem response"]
```

1. **GET /orders/742** reaches **OrderController**, which receives `742` as the order ID.
2. **OrderController** calls **OrderLookup**. The controller asks for an order rather than deciding how the lookup works.
3. On the **found** branch, **OrderLookup** returns an **Order**. Spring writes the returned order as the **200 response**.
4. On the **missing** branch, **OrderLookup** throws **OrderNotFoundException**, so the controller never returns an order.
5. Spring routes **OrderNotFoundException** to **OrderProblemAdvice**, where one mapping defines the status and public fields.
6. Spring writes that mapping as the **404 problem response**. The lookup code does not need to know the HTTP format.

Start with a Maven project that uses the Spring Boot `4.2.0` parent and Java `25`. Add these dependencies to the project’s `pom.xml`; the parent manages their versions. The first runs the MVC application, and the second supports the focused test at the end of the lesson.

```xml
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
```

Put each public type in its own file. The application class lives in `com.example.orders` so Boot’s component scan finds the controller, lookup, and advice in the same package. Component scanning discovers annotated classes and registers them for Spring to create and wire.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}
```

The lookup holds a fixed in-memory map so that you can reproduce both outcomes without a database. The exception carries the order ID as data. The web layer can use it without parsing the exception message.

```java
package com.example.orders;

public record Order(long id, String state) {
}
```

```java
package com.example.orders;

public class OrderNotFoundException extends RuntimeException {

    private final long orderId;

    public OrderNotFoundException(long orderId) {
        super("Order lookup found no record for ID " + orderId);
        this.orderId = orderId;
    }

    public long orderId() {
        return orderId;
    }
}
```

```java
package com.example.orders;

import java.util.Map;

import org.springframework.stereotype.Service;

@Service
public class OrderLookup {

    private final Map<Long, Order> orders = Map.of(
            741L, new Order(741L, "SHIPPED"));

    public Order require(long orderId) {
        Order order = orders.get(orderId);
        if (order == null) {
            throw new OrderNotFoundException(orderId);
        }
        return order;
    }
}
```

The constructor gives the controller its lookup dependency. `@PathVariable` binds the URL segment to the method argument; Spring converts the segment from text to `long` before calling the method.

```java
package com.example.orders;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {

    private final OrderLookup orders;

    public OrderController(OrderLookup orders) {
        this.orders = orders;
    }

    @GetMapping("/orders/{id}")
    public Order get(@PathVariable("id") long orderId) {
        return orders.require(orderId);
    }
}
```

`@RestControllerAdvice` marks a Spring component that supplies shared controller behavior and whose return values can be written to the response body. `@ExceptionHandler` marks a method for a particular exception type. Return `ProblemDetail` directly when you need the body and status but no special headers.

```java
package com.example.orders;

import java.net.URI;

import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

@RestControllerAdvice
public class OrderProblemAdvice {

    private static final URI ORDER_NOT_FOUND =
            URI.create("https://api.example.com/problems/order-not-found");

    @ExceptionHandler(OrderNotFoundException.class)
    public ProblemDetail orderNotFound(OrderNotFoundException failure) {
        ProblemDetail problem = ProblemDetail.forStatusAndDetail(
                HttpStatus.NOT_FOUND,
                "No order exists with ID " + failure.orderId() + ".");
        problem.setType(ORDER_NOT_FOUND);
        problem.setTitle("Order not found");
        problem.setProperty("orderId", failure.orderId());
        return problem;
    }
}
```

The advice creates a fresh `ProblemDetail` per failure. It leaves `instance` unset so MVC can fill it from the request. It deliberately does not copy `failure.getMessage()` into the body: the Java message is for maintainers, while `detail` is part of a public response.

**Key points**
- Keep business exceptions independent of HTTP; map them at the web boundary.
- Use `@RestControllerAdvice` to share mappings and `@ExceptionHandler` to select the failure type.
- Return a new `ProblemDetail` for each request rather than sharing mutable response state.

## Under the Hood

The line that connects the exception to the HTTP response is `@ExceptionHandler(OrderNotFoundException.class)`. Spring does not wrap every service call in this advice. It builds exception handling into MVC’s request processing and calls the advice only when a matching exception reaches that boundary.

At startup, `RequestMappingHandlerMapping` discovers `OrderController.get` and registers its HTTP mapping. The registered value is a `HandlerMethod`, which describes the target bean and Java method. Separately, `ExceptionHandlerExceptionResolver` discovers controller advice beans and builds an `ExceptionHandlerMethodResolver` for each advice that declares exception mappings. It retains those resolvers in an ordered cache. The resolver for `OrderProblemAdvice` records which method handles `OrderNotFoundException`. No `ProblemDetail` body is made at startup.

Spring’s standard MVC configuration puts `ExceptionHandlerExceptionResolver` first among its standard exception resolvers, followed by `ResponseStatusExceptionResolver` and `DefaultHandlerExceptionResolver`. A *resolver* is a component that has a chance to turn an exception into a response. The latter two handle cases such as exceptions with an explicit response status and known MVC exceptions, respectively. Custom configuration can change the resolver chain; this example uses the default.

```mermaid
sequenceDiagram
    participant DS as Servlet
    participant HA as RequestMappingHandlerAdapter
    participant OC as Controller
    participant ER as Resolver
    participant IH as ServletInvocableHandlerMethod
    participant OA as Advice
    participant RH as HttpEntityMethodProcessor
    participant JW as Writer
    DS->>HA: Handle the selected HandlerMethod
    HA->>OC: Invoke get with the converted id
    OC-->>HA: Throw OrderNotFoundException
    HA-->>DS: Propagate exception
    DS->>ER: Resolve exception via the resolver chain
    ER->>IH: Invoke the matching exception handler
    IH->>OA: Invoke orderNotFound
    OA-->>IH: Return ProblemDetail
    IH->>RH: Dispatch return value
    RH->>RH: Mark request handled, fill missing instance, set status
    RH->>JW: Write JSON using the selected media type
    JW-->>RH: Body written
    RH-->>IH: Return
    IH-->>ER: Return with request handled
    ER-->>DS: Return empty ModelAndView
```

1. **Servlet** is `DispatcherServlet`, the entry point for MVC requests. It finds the registered `HandlerMethod` through `RequestMappingHandlerMapping` and delegates invocation to `RequestMappingHandlerAdapter`. The adapter resolves the `id` path variable to a `long` and invokes **Controller**, which is `OrderController`.
2. **Controller** calls `OrderLookup.require`. The exception propagates back through the adapter to **Servlet** instead of producing a normal return value.
3. **Servlet** starts exception resolution and passes the exception and the original handler through the resolver chain to **Resolver**, `ExceptionHandlerExceptionResolver`. The resolver checks the controller’s own exception handlers first, if it has any. It then checks applicable advice beans in order. Our controller has no local handler, so the shared mapping is available.
4. **Resolver** invokes **Advice**, `OrderProblemAdvice`, through `ServletInvocableHandlerMethod`, with the matching `OrderNotFoundException` argument. The lookup already failed; the advice describes that failure rather than trying the lookup again.
5. **Advice** returns a `ProblemDetail`. `ServletInvocableHandlerMethod` dispatches that result to the configured return-value handlers.
6. `HttpEntityMethodProcessor` handles the direct `ProblemDetail` return. It marks the request handled, wraps the problem in a `ResponseEntity`, fills an absent `instance` from the request URI path, and sets the HTTP status from the problem. It then delegates body writing to **Writer**, a compatible HTTP message converter. A *message converter* turns Java values into HTTP body bytes and can do the reverse for request bodies.
7. **Writer** writes the JSON with the selected content type. In this application, Jackson serializes the standard fields, and Spring’s Jackson support writes entries from `ProblemDetail`’s properties map as top-level members. That is why `orderId` is not nested inside a `properties` object.
8. **Resolver** returns an empty `ModelAndView` to **Servlet** to signal that it handled the exception directly. `DispatcherServlet` does not try to render a view or send the exception to the next resolver.

MVC first uses *content negotiation* to match `Accept` against the media types it can produce. If that finds no compatible media type for a `ProblemDetail`, MVC tries its problem media types as a fallback. In this application, even `Accept: text/plain` can receive `application/problem+json`. The diagnostic requests below explicitly accept `application/problem+json`, so they do not need that fallback.

For this synchronous endpoint, invocation, exception resolution, and body serialization all run on the thread handling the servlet request. There is no separate error-processing worker. The routing registry and advice mappings are shared across requests, but each exception and each problem body belongs to one request. If the serializer or client connection is slow, writing the error can still occupy the thread.

### See It Yourself

Add these settings to `src/main/resources/application.yml`. The loggers show the selected exception handler and response-body processing. `spring.mvc.problemdetails.enabled` asks Boot to configure problem responses for built-in MVC exceptions; it is not required for your own advice to return `ProblemDetail`.

```yaml
spring:
  mvc:
    problemdetails:
      enabled: true
logging:
  level:
    "org.springframework.web.servlet.mvc.method.annotation.ExceptionHandlerExceptionResolver": DEBUG
    "org.springframework.web.servlet.mvc.method.annotation.HttpEntityMethodProcessor": DEBUG
```

Start the application with `mvn spring-boot:run`, then make these requests:

```bash
curl -i -H 'Accept: application/problem+json' \
  http://localhost:8080/orders/742

curl -i -H 'Accept: application/problem+json' \
  http://localhost:8080/orders/not-a-number
```

For `742`, look for `OrderProblemAdvice` in the resolver log, then inspect the `404` response. For `not-a-number`, conversion to `long` fails before `OrderController.get` can run. With Boot’s built-in problem handling enabled, expect a `400 Bad Request`, not your `order-not-found` type. To see the difference in a debugger, set breakpoints in `OrderController.get` and `OrderProblemAdvice.orderNotFound`. The first request hits both; the second hits neither. Keep the diagnostic log levels out of your normal production configuration.

**Key points**
- MVC discovers advice at startup and selects a matching handler when a request fails.
- A controller’s local exception handler is checked before shared advice.
- Response handling sets the HTTP status, fills an absent `instance`, and delegates serialization to a converter.
- Argument conversion can fail before your controller or business lookup runs.

## Keep the Failure Path Predictable

A global mapper is an easy place to hide an outage by accident. Imagine replacing the in-memory map with a database lookup. “No matching row” and “the database did not answer” are different outcomes. Returning `404` for both tells customers that their orders disappeared and makes a dependency outage look like ordinary traffic.

```mermaid
flowchart TD
    Failure["Request fails"] --> Kind["What failed?"]
    Kind -->|order absent| Missing["404 order-not-found"]
    Kind -->|invalid path value| Invalid["400 built-in problem"]
    Kind -->|unexpected exception| Unexpected["500 server error"]
    Missing --> Small["Bounded public body"]
    Invalid --> Small
    Unexpected --> Small
    Unexpected --> Diagnostics["Private diagnostics"]
```

1. When a **Request fails**, **What failed?** asks which outcome the application can actually establish. Do not classify failures based on whether an exception message happens to contain a word.
2. If the **order absent** branch applies, return **404 order-not-found**. The lookup established that there was no order to return.
3. For an **invalid path value**, return a **400 built-in problem**. A path segment that cannot become a `long` does not reach the order lookup.
4. For an **unexpected exception**, preserve **500 server error** behavior. An unclassified failure is not evidence that the order is missing.
5. Each path should have a **Bounded public body**: a small response with intentional fields, not an exception graph, a stack trace, or a copy of the request. The default server-error body need not be a problem response.
6. An unexpected failure also needs **Private diagnostics**: sanitized information in server-side logs or tracing, not diagnostic details in the public body.

Here is a mapper you should **not** register. It catches every `Exception`, assigns `404`, and puts an internal message on the wire. It can also take a framework exception away from a resolver that would have supplied a more appropriate status and headers.

```java
package com.example.orders;

import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

@RestControllerAdvice
public class OverbroadOrderAdvice {

    @ExceptionHandler(Exception.class) // Wrong: a failure is not proof of absence.
    public ProblemDetail handleFailure(Exception failure) {
        return ProblemDetail.forStatusAndDetail(
                HttpStatus.NOT_FOUND, failure.getMessage());
    }
}
```

The working `OrderProblemAdvice` takes the narrower approach: catch only `OrderNotFoundException` and write a public message from known values. Leave unknown exceptions unmapped unless you have a specific requirement for the `500` response. In Boot’s ordinary servlet setup, an unhandled request failure can reach the separate `/error` dispatch, where `BasicErrorController` supplies a default response. Do not document that fallback as `application/problem+json` just because your order advice produces that format.

Defaults are useful for framework failures because the status is not the entire response. A `405 Method Not Allowed` response must include an `Allow` header listing supported methods. If you replace a built-in mapping, keep the headers required by the HTTP behavior you are preserving. When you do need to customize built-in MVC errors, `ResponseEntityExceptionHandler` is Spring’s base class for that job. It lets you customize the framework’s response handling rather than replacing it with an undifferentiated `Exception.class` mapping. Start with the default until a client requirement justifies changing it.

Pay attention to ordering when you add a second advice bean. A match in a higher-priority advice can win before Spring considers a more specific match in a lower-priority one. Moving a broad handler into a different class does not make it harmless. For a small API, one advice with a few precise handlers is easier to audit than several overlapping ones.

Under load, the error path is still work. Throwing a normal Java exception usually captures a stack trace, and formatting and shipping that trace for every expected `404` adds work to an already busy request path. Count expected misses by status and problem type; do not use the order ID as a metric label, which would create a separate time series for each distinct ID. Reserve diagnostic logs for cases you need to investigate. If absent records are a routine result of a high-volume lookup, consider returning an explicit absence result from that lookup and constructing the same HTTP problem at the web boundary without throwing for every miss.

Decide what the caller is allowed to learn before writing public details. In this demo, echoing the numeric ID merely repeats what the caller sent. In a real API, a different response for “exists but belongs to someone else” can reveal that another customer’s order exists. Apply the access rule before choosing the response. Keep raw query text, credentials, and internal exception messages out of `detail`, `instance`, and extension members.

**Key points**
- Map known failures precisely; never translate an unknown exception into `404`.
- Preserve required HTTP headers when customizing framework errors.
- Keep expected error responses small and metrics labels limited to a fixed set.
- Public problem details describe what the caller may know, not what the server knows.

## What ProblemDetail Is NOT

```mermaid
flowchart LR
    Problem["ProblemDetail"] --> Body["Public HTTP error body"]
    Diagnostics["Server diagnostics"] --> Operators["Operators"]
    Filter["Security filter"] --> Security["Security response"]
    Stream["Started response"] --> Partial["Partial response"]
```

1. **ProblemDetail** describes the **Public HTTP error body**. It is meant for the caller, not for recording everything that happened in the server.
2. **Server diagnostics** go to **Operators** through private logs or traces. Those records can explain failures without changing the client contract.
3. A **Security filter** can make a **Security response** before MVC sees the request. Controller advice does not turn that response into a problem body.
4. A **Started response** can become a **Partial response** if writing fails after the status and headers are sent. An error object cannot replace bytes already sent to the caller.

### Not an Exception or a Log Entry

`ProblemDetail` is data. It does not throw, log, roll back work, or undo an order update. The exception interrupts the normal Java call path; the mapper describes the result over HTTP. If a failure needs investigation, record diagnostics separately with the information authorized operators need. A problem body sent to the client should stand on its own even when no diagnostic log is available.

### Not a Handler for Every HTTP Failure

“Global” in controller advice means shared across applicable MVC controllers, not across all layers that can answer an HTTP request. A servlet *filter* runs around servlet processing and can reject a request before it reaches a controller. If Spring Security rejects a request there, configure the security response at that boundary. If a reverse proxy rejects a request before forwarding it, the application cannot format that response at all. Check the response source before debugging advice that was never invoked.

### Not a Way to Replace a Committed Response

A response is *committed* once its status and headers have been sent. If a large download starts as `200 OK` and fails halfway through, the server cannot turn it into a fresh `500` with a JSON body on the same response. The client may instead see a truncated download or a connection error. Perform checks that can fail before you start writing. For failures that inherently happen during writing, make sure the caller can detect incomplete output.

**Key points**
- A problem body is public response data, not an exception or a diagnostic record.
- MVC advice cannot handle a rejection made before MVC receives the request.
- Once the response is committed, the status and body format cannot be replaced.

## Putting It All Together

Test the HTTP contract, not just the code that constructs the object. Calling `OrderProblemAdvice.orderNotFound` directly can show that the method sets a type URI, but it cannot show that MVC finds the advice, sends the right HTTP status, or writes `orderId` at the top level. Those are exactly the behaviors the checkout screen depends on.

A *web slice test* loads the MVC parts of the application without starting the full application or opening a server port. `@WebMvcTest` sets up that slice, and `MockMvcTester` runs requests through MVC and provides assertions on the results. Import the real `OrderLookup` here because its fixed map makes both outcomes easy to exercise without a database.

```mermaid
flowchart TD
    Test["MVC slice test"] --> Existing["Request for 741"]
    Test --> Missing["Request for 742"]
    Existing --> Success["Assert 200 and order ID"]
    Missing --> Error["Assert 404 and media type"]
    Error --> Fields["Assert public problem fields"]
```

1. **MVC slice test** sends both **Request for 741** and **Request for 742** through Spring MVC. It exercises the controller, shared advice, and response writing without a network connection.
2. **Request for 741** leads to **Assert 200 and order ID**. The success check makes sure the normal response is still an order.
3. **Request for 742** leads to **Assert 404 and media type**. Check both the transport status and the declared JSON format.
4. **Assert public problem fields** checks the stable type, repeated status, occurrence path, and numeric extension. It avoids pinning a sentence the client should not parse.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;

@WebMvcTest(OrderController.class)
@Import(OrderLookup.class)
class OrderControllerTest {

    private final MockMvcTester mvc;

    @Autowired
    OrderControllerTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void returnsTheExistingOrder() {
        var result = mvc.get().uri("/orders/741")
                .accept(MediaType.APPLICATION_JSON)
                .exchange();

        assertThat(result).hasStatusOk();
        assertThat(result).bodyJson().extractingPath("$.id")
                .isEqualTo(741);
    }

    @Test
    void returnsTheMissingOrderProblem() {
        var result = mvc.get().uri("/orders/742")
                .accept(MediaType.APPLICATION_PROBLEM_JSON)
                .exchange();

        assertThat(result).hasStatus(404);
        assertThat(result).hasContentTypeCompatibleWith(
                MediaType.APPLICATION_PROBLEM_JSON);
        assertThat(result).bodyJson().extractingPath("$.type")
                .isEqualTo("https://api.example.com/problems/order-not-found");
        assertThat(result).bodyJson().extractingPath("$.status")
                .isEqualTo(404);
        assertThat(result).bodyJson().extractingPath("$.instance")
                .isEqualTo("/orders/742");
        assertThat(result).bodyJson().extractingPath("$.orderId")
                .isEqualTo(742);
    }
}
```

Run `mvn -Dtest=OrderControllerTest test`. The test fixes the boundary that matters: the same URL pattern still returns an order for `741`, and the failure for `742` has the format and identity that the client expects. If you later promise problem bodies for malformed path values or custom `500` responses, add tests for those cases at the boundary that produces them. The missing-order test does not prove those contracts.

When you add your next mapping, ask what the caller will do differently. Give the failure its own problem type when the answer is concrete, such as sending the customer back to their orders. Otherwise, a standard HTTP status and a short explanation may be enough. The point of centralizing error handling is not to give every exception a name on the wire; it is to make the failures your clients need to act on predictable.

**Key points**
- Test status, media type, and stable problem fields through MVC.
- Keep human-readable copy free to change unless the API explicitly promises it.
- Add problem types for distinctions clients can act on.
