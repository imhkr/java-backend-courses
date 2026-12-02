# The DispatcherServlet

`GET /orders/42` returns JSON on your laptop. In production, the same URL sometimes returns `404`, sometimes returns `406`, and sometimes never reaches the first line of your controller. The access log tells you what went back to the caller. It doesn't tell you which part of the application made that decision.

Start by separating the decisions. The servlet container, the server component that runs your Java web application, decides which servlet receives the request. A servlet is a Java component the container calls to handle HTTP traffic. Once Spring MVC receives the request, it still has to choose your controller method, prepare its arguments, invoke it, and turn the result into an HTTP response.

That distinction changes how you debug. If no controller method was selected, a breakpoint inside the method is useless. If the method returned an object but the client refused the formats the server can write, the breakpoint is equally misleading: your code ran, but the response still failed.

We'll follow one order lookup through each decision. Then we'll break it on purpose by asking for the wrong response format and by failing after the response has started. The two failures need different fixes because they happen on opposite sides of a boundary the server cannot undo.

**`DispatcherServlet` is Spring MVC's front controller: the servlet that coordinates handler selection, invocation, and response processing for the requests the container sends it.**

## Two Routing Decisions

A *front controller* is a single entry point that delegates to specialised components. In a typical Spring Boot MVC application using `spring-boot-starter-webmvc`, Boot registers `DispatcherServlet` with the servlet container and normally maps it to `/`. That servlet mapping is not the same thing as `@GetMapping("/orders/{id}")`. The first tells the container which servlet to call; the second tells Spring MVC which Java method can handle a request that has already arrived at that servlet.

```mermaid
flowchart LR
    A["Client"] --> B["Tomcat"]
    B --> C["Servlet mapping"]
    C --> D["Filter chain"]
    D --> E["DispatcherServlet"]
    E --> F["MVC handler mapping"]
    F --> G["Order method"]
```

1. **Client** sends `GET /orders/42` over HTTP.
2. **Tomcat**, the embedded servlet container in this example, accepts the request and consults **Servlet mapping** to select the target servlet.
3. **Servlet mapping** selects the registration for `DispatcherServlet`. Tomcat runs **Filter chain** on the way to that servlet.
4. **Filter chain** consists of components that can forward a request to the next component, wrap it, or produce a response without continuing. If the filters continue, Tomcat calls **DispatcherServlet**.
5. **DispatcherServlet** asks **MVC handler mapping** for a handler, meaning the object or method that should handle the request.
6. **MVC handler mapping** can select **Order method**. Selection alone does not invoke the method; the servlet delegates invocation to another component.

The distinction matters for a `404`. A reverse proxy can return one before Tomcat receives the request. Tomcat can return one without routing to Spring MVC. Spring MVC can return one because nothing can serve the path. A controller can also deliberately return one because order `42` does not exist. Start with the outermost layer where you can confirm the request arrived, then work inward. Don't add a controller mapping until you know the request reached the code that reads it.

A path match is not necessarily an endpoint match. A *request mapping* is a set of conditions, such as the path, HTTP method, and supported response media type. A *media type* names a representation format, such as `application/json`. `POST /orders/42` and `GET /orders/42` with `Accept: application/xml` can fail for different reasons even though both requests use a known path.

The design keeps these decisions out of your business methods. Its cost is a few more places to inspect when a request fails. The useful question isn't just “Did the route match?” It's “Which component had enough information to reject this request?”

**Key points**
- Tomcat selects a servlet; Spring MVC selects a handler.
- A filter can return a response before `DispatcherServlet` runs.
- A status code alone does not identify the component that produced it.

## One Endpoint, Three Outcomes

Use a lookup with one known order. The `id` lives in a *path variable*, a named portion of the URL matched by `{id}`. `@PathVariable("id")` tells Spring MVC to take that captured text and convert it to the method parameter's type. An explicit variable name also means this example doesn't rely on Java parameter-name metadata.

```java
package com.example.orders;

import java.util.Map;
import java.util.Optional;

import org.springframework.stereotype.Service;

@Service
public class OrderCatalog {

    private final Map<Long, Order> orders =
            Map.of(42L, new Order(42L, "SHIPPED"));

    public Optional<Order> find(long id) {
        return Optional.ofNullable(orders.get(id));
    }

    public record Order(long id, String status) {
    }
}
```

```java
package com.example.orders;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {

    private final OrderCatalog catalog;

    public OrderController(OrderCatalog catalog) {
        this.catalog = catalog;
    }

    @GetMapping(path = "/orders/{id}", produces = "application/json")
    public ResponseEntity<OrderCatalog.Order> find(@PathVariable("id") long id) {
        return ResponseEntity.of(catalog.find(id)); // Empty means this order is missing.
    }
}
```

Place both classes under the package scanned by your Boot application. `OrderCatalog` uses an immutable map so you can isolate the servlet behavior without a database or mutable state. The controller takes its dependency through the constructor. `ResponseEntity` is an explicit HTTP result: it carries a status, headers, and an optional body. Here its `of` factory turns a present order into `200 OK` and an empty `Optional` into `404 Not Found`.

The `produces` condition says this method serves JSON. The client's `Accept` header lists the response formats it is willing to receive. Spring MVC uses that information during handler selection; `produces` is not merely a header to add after the method returns.

```mermaid
flowchart TD
    A["GET /orders/42 or /orders/99"] --> B{"Accept allows JSON?"}
    B -->|No| C["406 before invocation"]
    B -->|Yes| D["OrderController.find"]
    D -->|Order exists| E["200 with JSON"]
    D -->|Order missing| F["404 without a body"]
```

1. **GET /orders/42 or /orders/99** gives MVC a path and HTTP method that fit the same mapping.
2. **Accept allows JSON?** checks the requested response format against the mapping's `produces` condition.
3. **406 before invocation** is the outcome for an XML-only request in this example: the mapping cannot satisfy the requested format, so MVC never invokes the method.
4. **OrderController.find** runs for an acceptable request after MVC converts the captured path text to a `long`.
5. **200 with JSON** results when the catalog contains the order and MVC writes it in the selected format.
6. **404 without a body** results when the catalog returns an empty `Optional`. The controller chose this status; the mapping was not missing.

Try all three requests against a running copy of the application:

```bash
curl -i -H 'Accept: application/json' http://localhost:8080/orders/42
curl -i -H 'Accept: application/json' http://localhost:8080/orders/99
curl -i -H 'Accept: application/xml'  http://localhost:8080/orders/42
```

The first response has a JSON object with `id` equal to `42` and `status` equal to `"SHIPPED"`. The second has no order to write. The third is `406 Not Acceptable`. Don't use the presence or shape of an error body to infer whether the controller ran: error rendering can be configured separately from this endpoint.

Now try `GET /orders/not-a-number` with `Accept: application/json`. The path pattern still matches, but argument conversion fails before the method body runs. With the standard MVC exception handling, the result is `400 Bad Request`. This gives you a useful comparison: a mapping rejection, an argument rejection, and a business-level absence all happen at different points.

**Key points**
- `produces` constrains handler selection, not just response writing.
- A matching route can fail before your method receives its arguments.
- `ResponseEntity.of` lets the selected handler return a deliberate `404`.

## Under the Hood

### What startup builds

There are two kinds of setup. First, the Spring application context, the container that creates and tracks Spring-managed objects, builds MVC's shared components. `RequestMappingHandlerMapping` discovers controller methods while that bean is initialised. It turns annotation conditions such as the path, method, and media type into `RequestMappingInfo` and registers those conditions with a `HandlerMethod`. A `HandlerMethod` identifies the controller bean and the Java method to call. The mapping registry keeps these registrations and an index for literal paths, so MVC doesn't scan controller annotations on every request. `/orders/{id}` is a pattern rather than a literal URL.

Second, when the servlet container initialises `DispatcherServlet`, the servlet's `initStrategies` method gathers the components it will delegate to, including handler mappings, handler adapters, exception resolvers, and view resolvers. A *handler adapter* knows how to invoke a particular kind of handler. An *exception resolver* tries to turn a failure into a response. A *view resolver* can turn a logical view name into an object that renders a response, typically HTML. The servlet can initialise as the server comes up or on the first request, depending on its load-on-startup setting. That timing is separate from the creation of the MVC beans.

Boot creates embedded Tomcat during the application context's `onRefresh()` phase, but its connectors, which listen for incoming traffic, do not start accepting it there. `WebServerStartStopLifecycle` starts the web server during `finishRefresh()`, after the context has built its eager singleton beans. Seeing Tomcat construction in a startup trace does not mean clients can already connect.

### What one request does

For a normal synchronous request, Tomcat supplies the Jakarta Servlet request and response objects and invokes the servlet on a request-processing thread. *Synchronous* means the handler and response processing finish as part of that dispatch; the servlet doesn't make every controller invocation a background task. The diagram follows a successful JSON request and omits the filters that already ran.

```mermaid
sequenceDiagram
    participant T as Tomcat
    participant D as Dispatcher
    participant M as Mapping
    participant A as Adapter
    participant C as Controller
    T->>D: Dispatch GET orders/42
    D->>M: Look up handler
    M-->>D: Return execution chain
    D->>A: Invoke selected handler
    A->>C: Call find with id 42
    C-->>A: Return ResponseEntity
    A-->>D: Body written, no view
    D-->>T: Complete dispatch
```

1. **Tomcat** calls **Dispatcher** for `GET /orders/42` after the filter chain allows the request through.
2. **Dispatcher** asks **Mapping** to look up a handler using the actual request, including its method and headers.
3. **Mapping** returns an execution chain to **Dispatcher**: the selected handler plus the interceptors that apply to it. An interceptor is an MVC callback that can run around handler execution.
4. **Dispatcher** checks the chain's before-handler callbacks and uses **Adapter** to invoke this kind of handler.
5. **Adapter** resolves the method arguments and calls `find` on **Controller** with the numeric value `42`.
6. **Controller** returns a `ResponseEntity` to **Adapter**, which now has the status and order body to process.
7. **Adapter** handles the status and body, reporting to **Dispatcher** that there is no view to render. The response has been written through the servlet response; this does not mean the client has already received every byte.
8. **Dispatcher** finishes the dispatch, including applicable completion callbacks, and returns control to **Tomcat**.

The servlet entry path on this GET goes through `FrameworkServlet`, the superclass that integrates a servlet invocation with the Spring web application context. Its `processRequest` method calls `DispatcherServlet.doService`, which calls `doDispatch`. `doDispatch` is the useful breakpoint if you want to see delegation instead of stepping through the container's call stack.

`DispatcherServlet.getHandler` tries the configured `HandlerMapping` instances in order and uses the first non-null result. For annotated controllers, that mapping is usually `RequestMappingHandlerMapping`. Its base registry logic in `AbstractHandlerMethodMapping` compares the request against registered conditions and selects the best matching method. For a successful match, Spring records request-specific information such as the best matching pattern and the captured `id` text as request attributes. The pattern and controller method registration are shared; the string `"42"` belongs to this request. Some partial matches produce errors instead of allowing MVC to proceed as if the path were unknown. A known path with an incompatible `produces` condition is one of them.

The result is a `HandlerExecutionChain`: a handler with its interceptors. `DispatcherServlet.getHandlerAdapter` chooses an adapter that supports the handler. For a `HandlerMethod`, that is `RequestMappingHandlerAdapter`. Before invocation, the servlet calls the chain's `preHandle` callbacks. If one returns `false`, MVC does not invoke the handler. That interceptor is responsible for handling the response, and the chain still runs completion callbacks for interceptors whose `preHandle` completed successfully with `true`.

Inside the adapter, `ServletInvocableHandlerMethod.invokeAndHandle` coordinates method invocation and return-value handling. It uses the argument-resolution machinery in `InvocableHandlerMethod` to build the argument array. A composite of argument resolvers finds a resolver that supports each parameter. For `@PathVariable`, `PathVariableMethodArgumentResolver` looks up the captured text, and Spring's data-binding machinery converts it to `long`. Only after all arguments are ready does invocation reach `OrderController.find`. That order is why `"not-a-number"` never enters the method body.

The adapter also uses a composite to choose a return-value handler. For `ResponseEntity`, that handler is `HttpEntityMethodProcessor`. It applies the status and headers, then selects an `HttpMessageConverter` if there's a body. A message converter writes a Java value into a particular HTTP representation. Selection depends on the body type, the acceptable and producible media types, and which installed converters can write them. With the Boot MVC JSON setup, the Jackson-backed converter serialises the order record and writes JSON through the servlet response. Without a writable converter, selecting and invoking the controller successfully would not be enough.

In this path the response is handled directly, so the adapter returns no `ModelAndView`, the holder for view information and data to render. A controller returning a view name takes a different path: the servlet can ask a `ViewResolver` for a `View` and then render it. For a normal synchronous completion, interceptor `postHandle` runs after the adapter returns and before any view rendering. That ordering makes it useful for certain view changes, but too late to depend on for changing the body of a `ResponseEntity`. Completion callbacks run after response processing.

When mapping or invocation throws an exception, the dispatcher can consult its `HandlerExceptionResolver` chain during dispatch result processing. A resolver may handle the response directly, provide a view, or decline and let the next resolver try. If MVC cannot resolve the failure, it propagates to the servlet container. A container error dispatch is a separate pass, not an automatic retry of your controller.

### See It Yourself

Enable targeted request-mapping logs locally. This shows registered mappings and lets you compare a successful selection with a request that fails the `produces` condition.

```yaml
logging:
  level:
    org.springframework.web.servlet.DispatcherServlet: DEBUG
    org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping: TRACE
```

Set breakpoints in `DispatcherServlet.doDispatch`, `RequestMappingHandlerAdapter.invokeHandlerMethod`, and `HttpEntityMethodProcessor.handleReturnValue`. For `/orders/42` with JSON accepted, expect all three. For an XML-only `Accept` header, expect to reach `doDispatch` but not the adapter in this example. For `/orders/not-a-number`, expect to reach the adapter but not the return-value processor for the order. Compare the call stacks rather than counting every breakpoint hit: error rendering can cause another dispatch. Remove the trace setting after the exercise; it is more detail than you normally want on a busy server.

**Key points**
- Startup registers controller methods; dispatch matches an individual request against those registrations.
- The mapping selects a handler, the adapter invokes it, and return-value processing decides how to write the result.
- Argument conversion can fail before invocation; response conversion can fail afterward.
- A direct HTTP body does not require view resolution.

## Where Production Breaks

A servlet response is *committed* once the server has sent its status and headers. Before commitment, the server may still be able to replace the status and body. After commitment, it cannot revise what it already sent. Calling `flushBuffer()` explicitly commits the servlet response; filling or flushing the response buffer can also cause commitment without that explicit call.

This is a practical boundary in error handling. The following endpoint represents a report generator that discovers a failure after it starts sending a file. It is intentionally broken and should not be deployed.

```java
package com.example.orders;

import java.io.IOException;
import java.nio.charset.StandardCharsets;

import jakarta.servlet.http.HttpServletResponse;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class EarlyCommitReportController {

    @GetMapping("/reports/early")
    public void report(HttpServletResponse response) throws IOException {
        response.setContentType("text/csv;charset=UTF-8");
        response.getOutputStream().write(
                "id,status\n".getBytes(StandardCharsets.UTF_8));
        response.flushBuffer(); // Wrong: commits success before generation finishes.
        throw new IOException("Report generation failed");
    }
}
```

The caller can receive `200 OK` and an incomplete report. Whether the client sees an interrupted transfer or simply an incomplete document depends on how the server and client handle the failure. An exception resolver cannot turn that already-started response into a clean JSON error.

For a small, bounded report, prepare the result before handing it to MVC. This example builds a tiny CSV from the same catalog and keeps the business `404` separate from the successful download.

```java
package com.example.orders;

import java.nio.charset.StandardCharsets;

import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class BufferedReportController {

    private final OrderCatalog catalog;

    public BufferedReportController(OrderCatalog catalog) {
        this.catalog = catalog;
    }

    @GetMapping(path = "/reports/small", produces = "text/csv")
    public ResponseEntity<byte[]> report() {
        return catalog.find(42L)
                .map(order -> {
                    byte[] body = ("id,status\n%d,%s\n"
                            .formatted(order.id(), order.status()))
                            .getBytes(StandardCharsets.UTF_8);
                    return ResponseEntity.ok()
                            .contentType(new MediaType("text", "csv", StandardCharsets.UTF_8))
                            .body(body); // Right: finish the bounded result before returning it.
                })
                .orElseGet(() -> ResponseEntity.notFound().build());
    }
}
```

```mermaid
flowchart TD
    A["Generate report"] --> B{"Response already committed?"}
    B -->|No| C["Failure can become an error response"]
    B -->|Yes| D["Status and headers cannot change"]
    D --> E["Client may receive a partial report"]
```

1. **Generate report** does the work needed to produce the representation and can fail at any point.
2. **Response already committed?** is the first question to ask when diagnosing why a failure did not produce the status you expected.
3. **Failure can become an error response** applies while the server can still replace the uncommitted response, provided an exception resolver or the container handles the failure.
4. **Status and headers cannot change** applies after commitment, even if an exception resolver runs.
5. **Client may receive a partial report** follows when generation or writing fails after some bytes have already been sent.

Buffering is not a solution for every download. The buffered code makes the generation step all-or-nothing, not delivery: the client can still disconnect while reading the completed result. And if hundreds of requests each build a large byte array, peak memory rises with the number of concurrent reports. For large exports that need all-or-nothing *publication*, generate the file separately and make it downloadable only after production finishes. If you stream instead, treat an incomplete download as a possible result and give callers a way to detect it, such as a known length or checksum when you have one.

The other boundary is time. On a synchronous request, a slow database call or remote HTTP call keeps the request active until it finishes or times out. With a bounded pool of platform threads, enough slow requests can occupy all available workers, so even a cheap endpoint waits. Changing the thread model doesn't increase database connection capacity or make the downstream service faster. Look at request duration alongside downstream latency, connection-pool waits, and server thread activity before blaming handler lookup. Set dependency timeouts that leave room for MVC to return an error before the upstream caller gives up.

There's also a concurrency trap even on fast requests. Spring controllers are normally singleton beans: concurrent requests call the same instance. Never store the current order ID, request object, or partially built response in a controller field for later use. In the example, the shared catalog is immutable and the current request's values are method arguments or local variables. A small load test can expose a race, but the safer design is not to create the shared mutable request state at all.

**Key points**
- Before commitment, an error can replace the response; afterward, it cannot.
- Buffer small outputs to separate generation failures from transfer failures.
- Slow dependencies consume capacity while synchronous requests wait.
- Keep request-specific state out of shared controller fields.

## What DispatcherServlet Is NOT

```mermaid
flowchart LR
    A["Tomcat and filters"] --> B["DispatcherServlet"]
    B --> C["Handler adapter and controller"]
    C --> D["Return-value processor"]
    D --> E["Converter or view path"]
```

1. **Tomcat and filters** handle container routing and any filter processing before MVC. They may finish the response without calling the servlet.
2. **DispatcherServlet** coordinates the MVC dispatch and selects delegates; it does not implement the controller's application rules.
3. **Handler adapter and controller** work together: the adapter prepares the invocation, and the controller returns the application result.
4. **Return-value processor** interprets that result, distinguishing, for example, a response entity from a view name.
5. **Converter or view path** produces the actual representation: a message converter writes a body, or MVC takes the view path and renders a view.

### Not the HTTP server

`DispatcherServlet` does not open sockets, accept HTTP connections, or select itself from the list of registered servlets. Tomcat does that work. If a client gets connection refused, inspecting `@GetMapping` is premature. If a filter writes an authentication error and stops the chain, an MVC method breakpoint won't fire. Locate the last layer that saw the request before changing a layer farther in.

### Not the controller invoker or JSON serializer

The servlet delegates invocation to an adapter and representation writing to return-value handling and converters. That is why a custom JSON representation calls for a Jackson or converter change, not a subclass of `DispatcherServlet`. It is also why a different handler type can use a different adapter without requiring the central dispatch loop to understand its calling convention. Replace only the component that owns the decision you need to change.

### Not a global exception boundary

The MVC resolver chain handles failures the dispatcher encounters in its processing path. It cannot catch every failure in the server, such as an exception thrown by a filter before the servlet runs. It also cannot replace a committed response. If a filter owns the rejection, handle or diagnose it at the filter or container layer. If MVC owns the failure and the response is uncommitted, a controller exception handler or MVC-level advice may be the right place to translate it.

**Key points**
- Container problems, MVC dispatch problems, and representation problems have different owners.
- Customise the delegate that owns the behavior before considering changes to the servlet.
- Exception handling has both a dispatch boundary and a response-commit boundary.

## Putting It All Together

When a production request surprises you, follow the order the framework follows. Capture the HTTP method, path, and relevant headers before you simplify the request. Removing `Accept` while reproducing a `406`, for example, can hide the exact condition that caused it. Use the same request at each checkpoint and ask for one positive piece of evidence: a container access record, a mapped handler, controller entry, or a converter failure.

```mermaid
flowchart TD
    A["Unexpected HTTP result"] --> B{"Reached DispatcherServlet?"}
    B -->|No| C["Check proxy, Tomcat, and filters"]
    B -->|Yes| D{"Selected a handler?"}
    D -->|No| E["Check mapping conditions"]
    D -->|Yes| F{"Entered controller?"}
    F -->|No| G["Check interceptors and arguments"]
    F -->|Yes| H["Check result, writing, and commitment"]
```

1. **Unexpected HTTP result** starts the investigation. Keep the original method, path, headers, status, and any partial body.
2. **Reached DispatcherServlet?** separates the outer server path from MVC processing. Use dispatch logs or a breakpoint to establish this.
3. **Check proxy, Tomcat, and filters** if the servlet wasn't called. Look for a proxy rejection, servlet registration mismatch, or a filter that stopped the chain.
4. **Selected a handler?** narrows the MVC path. A mapping trace can show whether the order method was selected or the mapping stage rejected the request.
5. **Check mapping conditions** if selection failed. Compare the path, HTTP method, and response media types before changing a controller.
6. **Entered controller?** distinguishes preparation and interception from execution of the business method.
7. **Check interceptors and arguments** if the method wasn't entered. An interceptor may have stopped the chain, or the adapter may have rejected a value such as `not-a-number`.
8. **Check result, writing, and commitment** if the method ran. Inspect what it returned or threw, how MVC tried to write it, and whether the response could still be changed.

For a repeatable check, exercise the actual MVC stack with `MockMvcTester`. This Spring test fixture calls MVC using mock servlet requests and responses. The slice below loads the controller and MVC infrastructure, replaces `OrderCatalog` with a Mockito mock, and uses no listening HTTP port. It checks not only the status but the boundary the request reached: whether the controller ever called its dependency.

```java
package com.example.orders;

import java.util.Optional;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.http.MediaType;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

@WebMvcTest(OrderController.class)
class OrderDispatchTest {

    @MockitoBean
    private OrderCatalog catalog;

    private final MockMvcTester mvc;

    @Autowired
    OrderDispatchTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void rejectsXmlBeforeCallingCatalog() {
        assertThat(mvc.get().uri("/orders/42").accept(MediaType.APPLICATION_XML))
                .hasStatus(406);
        verifyNoInteractions(catalog);
    }

    @Test
    void rejectsNonNumericIdBeforeCallingCatalog() {
        assertThat(mvc.get().uri("/orders/not-a-number").accept(MediaType.APPLICATION_JSON))
                .hasStatus(400);
        verifyNoInteractions(catalog);
    }

    @Test
    void returnsNotFoundAfterCallingCatalog() {
        when(catalog.find(99L)).thenReturn(Optional.empty());

        assertThat(mvc.get().uri("/orders/99").accept(MediaType.APPLICATION_JSON))
                .hasStatus(404);
        verify(catalog).find(99L);
    }
}
```

In the example application, use the `spring-boot-starter-webmvc-test` test dependency for this slice. The first two tests prove that the catalog was not consulted, for different reasons. The third proves that a `404` can come from an endpoint you reached. The slice does not prove that Tomcat opens the expected port, that a reverse proxy forwards the URL correctly, or that a client can detect a truncated download. Use a running-server check when one of those boundaries is the thing you need to verify.

The payoff is a shorter investigation: instead of treating the servlet as one opaque operation, you can point to the decision that failed. For `/orders/42`, those decisions are concrete: the container got the request to MVC, the mapping accepted the requested format, the adapter converted `42`, and a converter wrote the order. Change one input at a time and you can show exactly where the path diverges.

**Key points**
- Preserve the original request when reproducing an HTTP failure.
- Verify whether business code ran, not just which status came back.
- Use an MVC slice for dispatch behavior and a running server for network and container behavior.
