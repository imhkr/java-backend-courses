# Exception Handling with @ControllerAdvice

A client calls `GET /orders/84`. Order `84` does not exist, so the Java method that looks it up throws `OrderNotFoundException`. The client receives a generic `500 Internal Server Error` and retries. Nothing about the second request can make the order appear.

The team adds a `try`/`catch` to the controller, the class that handles the HTTP request. Now the client receives `404 Not Found`. Then a second controller needs the same rule. One controller returns `{"error":"missing"}`; the other returns plain text. The status is right, but clients still cannot rely on the body.

After the team moves the rule into one Spring MVC component, both controllers can throw the same exception and return the same error document. The document has a stable `type` that clients can recognize without parsing a sentence. An unsupported HTTP method still gets `405 Method Not Allowed`, with the `Allow` header intact.

That last detail matters. Sharing error rules should not mean turning every failure into your own JSON. You need to know which failures Spring MVC can see, which rule wins, and when it is too late to change the response.

**`@ControllerAdvice` marks a Spring bean whose exception-handling methods can apply across multiple Spring MVC controllers.**

## Decide What the Client Can Rely On

An exception describes what happened inside Java. An HTTP response describes what a remote caller can do about it. `OrderNotFoundException` is useful to application code because it identifies a missing order. `404 Not Found` is useful to a caller because it says the requested resource is unavailable. Neither requires putting a Java class name or stack trace on the wire.

A *problem detail* is an HTTP error document with standard fields defined by RFC 9457. Spring represents it with `ProblemDetail`. The HTTP status drives general behavior; the `type` URI identifies a particular problem. Use `title` for a short summary, `detail` for a safe explanation of this occurrence, and `instance` to identify the occurrence. A request path is useful context for `instance`, but it is not a unique support ticket.

Treat `type` as part of your public API. A client can branch on `https://api.example.com/problems/order-not-found`; it should not branch on the English text “No order exists with ID 84.” In a real API, use a URI under a domain you control. Do not change it because you renamed the exception or rewrote the message.

```mermaid
flowchart TD
    A["GET /orders/84"] --> B["Order lookup"]
    B -->|"Found"| C["200 with order"]
    B -->|"Missing"| D["OrderNotFoundException"]
    D --> E["Order advice"]
    E --> F["404 with problem detail"]
```
1. `GET /orders/84` asks for one order. The controller delegates to `Order lookup` rather than deciding what a missing order should look like on the wire.
2. If the lookup finds the order, `200 with order` is the normal response. `Order advice` does not run.
3. If the lookup finds no order, it throws `OrderNotFoundException`. That exception names the business outcome without choosing an HTTP status.
4. `Order advice` translates that outcome at the HTTP boundary. `404 with problem detail` gives the client both a standard status and an API-specific problem type.

Start with outcomes you understand. A missing order, a rejected state transition, and a request that failed input validation can each justify a public rule. “Something threw” is not a business outcome. For an unexpected fault, keep diagnostic information on the server and return a generic response at the boundary that owns that fault.

Do not introduce advice just to remove a small `if` from a controller. If there is only one endpoint and no shared rule, returning a response explicitly may be clearer. Advice pays for itself when several endpoints need the same policy, or when you want one place to test a public error contract.

**Key points**
- Map known business outcomes to HTTP responses at the HTTP boundary.
- Clients can branch on a stable problem `type`, not on `detail`.
- Use advice to share policy, not to hide ordinary control flow.

## Build a Narrow Error Policy

Use a Spring Boot application with `spring-boot-starter-webmvc`. Put each public type in its own source file under `com.example.orders`; keep the Boot application class in that package or a parent package so component scanning discovers the service, controller, and advice. The example uses a fixed map so you can study the response without a database.

```java
package com.example.orders;

public record OrderView(long id, String state) {
}
```

```java
package com.example.orders;

public final class OrderNotFoundException extends RuntimeException {

    private final long orderId;

    public OrderNotFoundException(long orderId) {
        super("No order exists with ID " + orderId);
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
public class OrderCatalog {

    private final Map<Long, OrderView> orders =
            Map.of(42L, new OrderView(42L, "CONFIRMED"));

    public OrderView find(long orderId) {
        OrderView order = orders.get(orderId);
        if (order == null) {
            throw new OrderNotFoundException(orderId);
        }
        return order;
    }
}
```

```java
package com.example.orders;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/orders")
public class OrderController {

    private final OrderCatalog catalog;

    public OrderController(OrderCatalog catalog) {
        this.catalog = catalog;
    }

    @GetMapping("/{orderId}")
    public OrderView get(@PathVariable("orderId") long orderId) {
        return catalog.find(orderId);
    }
}
```

The catalog does not build a `ProblemDetail`. A scheduled job or message consumer could reuse the lookup and handle a missing order without pretending it has an HTTP client. The advice is where the business exception acquires HTTP meaning.

```java
package com.example.orders;

import java.net.URI;

import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

@RestControllerAdvice(assignableTypes = OrderController.class)
public class OrderErrorAdvice {

    private static final URI ORDER_NOT_FOUND =
            URI.create("https://api.example.com/problems/order-not-found");

    @ExceptionHandler(OrderNotFoundException.class)
    public ProblemDetail orderNotFound(OrderNotFoundException failure) {
        ProblemDetail problem = ProblemDetail.forStatusAndDetail(
                HttpStatus.NOT_FOUND,
                "No order exists with ID " + failure.orderId() + ".");
        problem.setType(ORDER_NOT_FOUND);
        problem.setTitle("Order not found");
        return problem;
    }
}
```

`@ExceptionHandler` declares which exception a method can handle. `@RestControllerAdvice` combines `@ControllerAdvice` with `@ResponseBody`, so its return values are written to the HTTP body rather than used to select a page. The `assignableTypes` selector limits this rule to `OrderController` and assignable controller types. When several order controllers share this policy, broaden that selector deliberately; leaving off all selectors makes the advice eligible across controllers.

Spring MVC uses the `ProblemDetail` status as the HTTP status. It can fill in an unset `instance` from the request path. With the default JSON configuration and an appropriate `Accept` header, the response uses `application/problem+json`. The example builds the text from an allowlisted value—the numeric ID already supplied by the caller—instead of publishing whatever happens to be in the exception message.

```mermaid
flowchart LR
    A["OrderErrorAdvice"] --> B["Scope: OrderController"]
    B -->|"Eligible controller"| C["Match OrderNotFoundException"]
    C -->|"Exception matches"| D["Build ProblemDetail"]
    D --> E["Write 404 response"]
```
1. `OrderErrorAdvice` declares `Scope: OrderController`. Spring uses that scope to determine whether this advice applies to the controller involved in the request.
2. For an eligible controller, `Match OrderNotFoundException` checks whether the exception handler applies. A different failure does not select this method just because the controller matches.
3. On a match, `Build ProblemDetail` supplies a status, stable type, title, and safe detail.
4. `Write 404 response` uses that document as the body and its status for the HTTP response. Returning it is not the same as throwing a second exception.

With the application running on port `8080`, ask for the error representation explicitly:

```bash
curl -i -H 'Accept: application/problem+json' \
  http://localhost:8080/orders/84
```

Expect a `404` with a problem document like this. Member order is not part of the contract.

```json
{
  "type": "https://api.example.com/problems/order-not-found",
  "title": "Order not found",
  "status": 404,
  "detail": "No order exists with ID 84.",
  "instance": "/orders/84"
}
```

If an error needs an HTTP header as well as a body, return a `ResponseEntity<ProblemDetail>` so the handler can set both. When Spring has already determined headers for a built-in MVC failure, preserve them. The `Allow` header on a `405`, for example, tells the caller which methods the resource supports; a nicer body is not a substitute for that header.

**Key points**
- Keep HTTP status and problem formatting out of reusable application code.
- Use a selector to make the reach of an advice bean explicit.
- Build public error text from data you intend to disclose.
- Preserve protocol headers when changing an error body.

## Under the Hood

Two distinct jobs are involved. During initialization, Spring MVC discovers advice and builds exception mappings. At request time, it chooses a matching method and invokes it. No proxy needs to wrap `OrderController.get` for `@ExceptionHandler` to work. The decision belongs to `DispatcherServlet`, the servlet that coordinates Spring MVC requests.

### Initialization: Build the Advice Map

A `HandlerExceptionResolver` is an MVC strategy that gets a chance to handle an exception. In the standard MVC configuration, the resolver chain includes `ExceptionHandlerExceptionResolver`, `ResponseStatusExceptionResolver`, and `DefaultHandlerExceptionResolver`, in that order. The first looks for annotated handler methods. The second handles exceptions such as `ResponseStatusException` and exceptions annotated with `@ResponseStatus`. The third maps standard MVC exceptions to their HTTP behavior.

During its `afterPropertiesSet()` initialization callback, `ExceptionHandlerExceptionResolver` discovers advice beans through `ControllerAdviceBean.findAnnotatedBeans`. A `ControllerAdviceBean` holds information about an advice bean, including its order and its controller applicability. The resolver inspects each advice type with `ExceptionHandlerMethodResolver`, which records mappings from exception types and producible media types to Java methods. A media type, such as `application/problem+json`, names the representation of a body.

The resolver stores advice method resolvers in an ordered map. It keeps a separate cache for controller-local exception method resolvers, keyed by controller class and populated as needed. `ExceptionHandlerMethodResolver` also caches mapping lookups. These are shared lookup structures, not places to store the current request or exception. Conflicting mappings for the same exception type and media type on one advice type can fail during initialization; the corresponding problem in a controller's local handlers can surface when MVC first inspects that controller.

### Request Time: Resolve, Invoke, Write

On a conventional synchronous servlet request, the servlet container's request thread runs the controller and the exception-resolution path. `RequestMappingHandlerAdapter` invokes `OrderController.get`. When the catalog throws, the failure propagates back through the adapter to `DispatcherServlet`. The servlet processes the dispatch result and calls `processHandlerException`, which gives the registered resolvers their chance to resolve it.

```mermaid
sequenceDiagram
    participant D as Dispatcher
    participant C as Controller
    participant R as Resolver
    participant A as Advice
    participant W as Body writer
    D->>C: Invoke get through adapter
    C-->>D: Exception propagates
    D->>R: Try to resolve exception
    R->>R: Check local then ordered advice
    R->>A: Invoke orderNotFound
    A-->>R: Return ProblemDetail
    R->>W: Handle return value
    W-->>R: Set status and write body
    R-->>D: Return handled result
```
1. `Dispatcher` is `DispatcherServlet`. It asks the adapter to invoke `Controller`, the `OrderController` selected for the route.
2. `Controller` calls the catalog. The exception propagates back to `Dispatcher`; there is no successful return value to write.
3. `Dispatcher` asks `Resolver`, here `ExceptionHandlerExceptionResolver`, to handle the failure as part of the resolver chain.
4. `Resolver` first looks for a matching handler on `Controller`. If none matches, it checks ordered advice beans, skipping those that do not apply.
5. `Resolver` invokes `Advice`, the `OrderErrorAdvice` bean, and makes the matching exception available to `orderNotFound`.
6. `Advice` returns a `ProblemDetail`. It has described the response but has not written bytes.
7. `Resolver` hands the return value to `Body writer` through MVC's return-value handling infrastructure.
8. `Body writer` sets the HTTP status and uses a message converter to serialize the body to the servlet response.
9. `Resolver` returns a handled result to `Dispatcher`, so the servlet does not try to render a view or ask another resolver for an answer.

More precisely, `ExceptionHandlerExceptionResolver` prepares a `ServletInvocableHandlerMethod` for the selected method. It supplies the exception and its causes as available arguments, then calls `invokeAndHandle`. In this example, `RequestResponseBodyMethodProcessor` handles the `ProblemDetail` returned by the advice. It sets the status, supplies the request path if `instance` is unset, and uses HTTP message conversion to write the selected representation. A handled response yields an empty `ModelAndView`: no view still needs rendering. By contrast, a resolver returning `null` means it did not resolve the exception and the chain can continue.

The method selection rules are more important than the cache. Within one controller or advice type, a matching outer exception takes precedence over going deeper into its cause chain for a given media type. Among applicable mappings for that exception, Spring prefers the closest exception type. A direct match for `OrderNotFoundException` is more specific than one for `RuntimeException`. But Spring does not compute a single best match across all advice beans. A cause match in a higher-priority advice bean can win before Spring even considers a direct match in a lower-priority bean. A matching controller-local method is considered before either.

`ExceptionHandlerExceptionResolver` also uses the request's acceptable media types when it looks for a method. If an API and a browser need different representations for the same exception, `@ExceptionHandler(produces = ...)` can distinguish those mappings. The `produces` condition constrains handler selection; it does not make an incompatible client `Accept` header compatible. The actual body still needs a message converter that can write the selected representation.

### See It Yourself

Set the resolver's logging level in `application.yml`, then send the missing-order request. Add breakpoints to separate the two phases: `ExceptionHandlerExceptionResolver.afterPropertiesSet()` at application startup, then `DispatcherServlet.processHandlerException`, `ExceptionHandlerExceptionResolver.getExceptionHandlerMethod`, and `RequestResponseBodyMethodProcessor.handleReturnValue` during the request.

```yaml
logging:
  level:
    org.springframework.web.servlet.mvc.method.annotation.ExceptionHandlerExceptionResolver: DEBUG
```

At the selection breakpoint, inspect the controller type, the thrown exception, and the selected method. At the return-value breakpoint, inspect the `ProblemDetail` before it becomes JSON. Repeat with `GET /orders/42` and `Accept: application/json`: the normal response also uses message conversion, but it does not enter the exception resolver.

**Key points**
- Advice mappings are discovered at initialization; selection and invocation happen per failure.
- Controller-local matches beat advice; advice precedence is evaluated bean by bean.
- The selected handler creates the result; the return-value processor and converter write it.
- A resolver returning `null` passes the failure onward; an empty `ModelAndView` can mean it is handled.

## Keep Error Handling Correct Under Load

The most tempting production mistake is a global catch-all. The following advice is deliberately wrong. Do not register it alongside `OrderErrorAdvice`.

```java
package com.example.orders;

import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

@Order(Ordered.HIGHEST_PRECEDENCE)
@RestControllerAdvice
public class CatchAllOrderAdvice {

    @ExceptionHandler(Exception.class) // Captures failures owned by other resolvers.
    public ProblemDetail unexpected(Exception failure) {
        return ProblemDetail.forStatusAndDetail(
                HttpStatus.INTERNAL_SERVER_ERROR,
                "The request could not be completed.");
    }
}
```

The text is generic, which is good. The handler's reach is not. It can turn a known missing order into `500` before `OrderErrorAdvice` gets a turn. Because this advice has no controller selector, it can also catch a method mismatch raised before MVC selects a controller. Instead of returning `405` with `Allow`, it returns `500` without it. Clients that retry server errors now generate load for requests that cannot succeed.

The right replacement is the narrow `OrderErrorAdvice`: match the outcome you own and leave other exceptions unresolved by that bean. Do not try to fix the catch-all simply by moving it to the lowest advice priority. It would still run inside `ExceptionHandlerExceptionResolver`, before `DefaultHandlerExceptionResolver`. If you need a common problem body for built-in MVC failures, use `ResponseEntityExceptionHandler` as the basis of a separate advice and customize the relevant handling without discarding the supplied status or headers. That class covers a defined set of MVC exceptions, not every `Exception`.

```mermaid
flowchart TD
    A["MVC failure"] --> B["Response committed?"]
    B -->|"Yes"| C["Record failure without rewriting"]
    B -->|"No"| D["Known application outcome?"]
    D -->|"Yes"| E["Specific advice"]
    D -->|"No"| F["Remaining MVC resolvers"]
    F -->|"Unresolved"| G["Servlet error handling"]
```
1. `MVC failure` starts the decision. A response is *committed* when its status and headers have been sent and can no longer be replaced.
2. If `Response committed?` is yes, `Record failure without rewriting`: a new error document cannot replace bytes the client already received.
3. If the response is not committed, ask `Known application outcome?`. This describes the ownership decision implemented by your exception mappings, not a separate Java hook.
4. On yes, `Specific advice` translates that exception into its public HTTP contract.
5. On no, `Remaining MVC resolvers` can still apply status annotations or standard MVC error behavior.
6. If none resolves it, the exception can propagate to `Servlet error handling`. For an uncommitted response, a Boot servlet application can handle an error dispatch through its `/error` endpoint.

Committed responses matter on downloads, streaming endpoints, and failures during serialization. An exception before the first write may still allow a normal error response. After data has gone out, a client may see partial data or a dropped connection. Appending a JSON problem to a partial CSV export does not produce a valid error response. Detect the incomplete transfer at the client and record the failure on the server; do not promise a replacement status.

Advice beans are normally singletons, meaning concurrent requests share the same instance. Keep the URI constant; construct a new `ProblemDetail` for every failure. A mutable problem stored in a field could let one request overwrite another request's detail or instance. Also keep the handler cheap. An extra database query to make an error message more specific uses the same request thread and may wait on the same failing database. During an outage, that turns a fast failure into a second timeout.

Distinguish expected failures from faults in your logs. A missing order should not emit a stack trace for every request. Unexpected failures need enough server-side context to investigate, including a correlation identifier if the system supplies one. Record them at an owning boundary instead of logging the same stack trace at every layer. Count failures by bounded categories such as status and problem type; order IDs and exception messages generate unbounded metric labels.

**Key points**
- A catch-all advice can erase both the correct status and required headers.
- Low advice priority does not put an advice after the standard MVC resolvers.
- Build a new problem document per request and avoid extra I/O in the handler.
- Once the response is committed, report the failure rather than rewriting it.

## What @ControllerAdvice Is NOT

Advice is a policy inside Spring MVC, not a rule that runs wherever a Java exception exists. Locate the failure first. The right owner depends on where the exception is raised and whether execution ever returns to MVC.

```mermaid
flowchart TD
    A["Failure location"] --> B["Filter before MVC"]
    A --> C["MVC dispatch"]
    A --> D["Detached worker task"]
    B --> E["Filter or container policy"]
    C --> F["MVC resolver chain"]
    D --> G["Worker failure policy"]
```
1. `Failure location` is the starting question: which part of the application receives the exception?
2. A failure in `Filter before MVC` can occur before the servlet runs. `Filter or container policy` must handle it; MVC does not automatically see it.
3. A failure during `MVC dispatch` can reach `MVC resolver chain`. This is where advice participates, provided a mapping applies and the response can still be written.
4. A `Detached worker task` finishes independently of the current request. `Worker failure policy` decides how to record or recover from that failure; the worker cannot rewrite the completed HTTP response.

### Not a Filter or Security Error Handler

A servlet filter can reject a request before it reaches `DispatcherServlet`. Spring Security's `ExceptionTranslationFilter` handles security exceptions that propagate through its part of the filter chain. It can call an `AuthenticationEntryPoint` when authentication is required or an `AccessDeniedHandler` for an authenticated caller denied access. An authentication entry point is not necessarily a JSON `401`; for a browser flow it may initiate a login redirect.

If you want security failures to use the same problem format, configure the owning security handlers and share the problem schema. Do not expect an order-specific advice to supply an authentication challenge. The same boundary applies to a controller selector: when no controller was selected, advice restricted to `OrderController` does not apply just because the URL starts with `/orders`.

### Not a Handler for Every Background Failure

MVC-managed asynchronous work is different from detached work. If a controller returns a `Callable` and that callable fails, MVC can carry the failure into an asynchronous redispatch. On redispatch the failure can enter the normal exception resolver chain, on a container thread that may differ from the original request thread.

If the controller instead schedules an independent export and sends `202 Accepted`, an exception in the export worker tomorrow cannot turn yesterday's response into a `500`. Persist the job outcome or report it through the worker's failure mechanism. A job-status endpoint can later describe the failure, but that is a new request with its own response.

### Not a Way to Undo Work

Returning `404` does not reverse writes. In an application with a transactional service, the transaction interceptor observes the outcome as the service method exits. An unchecked exception that leaves a transactional method normally triggers rollback under Spring's default rules. By the time MVC turns that exception into a `404`, it is choosing a representation, not making the rollback decision.

If code swallows the failure inside the transactional method, or if the transaction already committed before a message converter fails, changing the response cannot undo the write. Decide where the transaction ends independently of where you format the HTTP result. This is especially important for a write request whose client may retry after a response failure.

**Key points**
- Security failures need a policy at the security boundary.
- MVC-managed async failures can return to MVC; detached work cannot rewrite a completed response.
- An HTTP error describes an outcome; it does not roll back side effects.

## Putting It All Together

Test the wire contract, not just the advice method. A unit test that calls `orderNotFound` can verify fields on a Java object. It cannot show whether advice selection worked, whether JSON was produced, or whether another resolver still owns a `405`. A Spring Boot MVC test slice loads the web layer without starting a server and lets you check those behaviors together.

```mermaid
flowchart LR
    A["MVC contract test"] --> B["Missing order"]
    A --> C["Unsupported method"]
    B --> D["404 and stable problem type"]
    C --> E["405 and Allow header"]
```
1. `MVC contract test` makes requests through the MVC infrastructure, exercising routing, resolver selection, and response writing.
2. `Missing order` sends `GET /orders/84`. `404 and stable problem type` confirms that the advice runs and publishes the contract clients use.
3. `Unsupported method` sends `POST /orders/84`. `405 and Allow header` confirms that the order advice does not replace the framework's routing error or discard its protocol metadata.

Use `spring-boot-starter-webmvc-test`. `@WebMvcTest` includes MVC components such as controller advice; `@Import` brings in the small real catalog, which has no infrastructure dependencies. `MockMvcTester` executes the request against MVC without opening a port.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;

@WebMvcTest(OrderController.class)
@Import(OrderCatalog.class)
class OrderErrorContractTest {

    private final MockMvcTester mvc;

    @Autowired
    OrderErrorContractTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void missingOrderUsesThePublicProblemType() {
        var result = mvc.get()
                .uri("/orders/84")
                .accept(MediaType.APPLICATION_PROBLEM_JSON)
                .exchange();

        assertThat(result).hasStatus(HttpStatus.NOT_FOUND);
        assertThat(result).hasContentTypeCompatibleWith(
                MediaType.APPLICATION_PROBLEM_JSON);
        assertThat(result).bodyJson().extractingPath("$.type")
                .isEqualTo("https://api.example.com/problems/order-not-found");
        assertThat(result).bodyJson().extractingPath("$.status")
                .isEqualTo(404);
    }

    @Test
    void unsupportedMethodKeepsTheAllowHeader() {
        var result = mvc.post().uri("/orders/84").exchange();

        assertThat(result).hasStatus(HttpStatus.METHOD_NOT_ALLOWED);
        assertThat(result.getResponse().getHeaders(HttpHeaders.ALLOW))
                .flatExtracting(value -> java.util.Arrays.asList(value.split("\\s*,\\s*")))
                .contains("GET");
    }
}
```

The second test checks that `GET` is allowed without assuming that it is the only advertised method or that the methods appear in a particular order. This slice assumes the example does not install Spring Security. In a secured application, make the request with the credentials and any request token required by the security policy, or test that policy separately. Otherwise, a filter can reject the request before the MVC behavior you intend to test is reached.

When you add a new rule, name the client outcome first. Decide which controllers share it, which exception represents it, and which status, headers, and problem type belong on the wire. Then test one failure the new advice must handle and one it must leave alone. The second test is what keeps a convenient shared mechanism from quietly taking ownership of the entire API.

**Key points**
- Exercise advice through MVC to verify method selection, status, and serialization together.
- Test one response the advice owns and one it must not intercept.
- Keep shared error policy small enough that you can predict which rule wins.
