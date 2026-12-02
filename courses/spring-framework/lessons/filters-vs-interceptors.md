# Filters vs Interceptors

Your team runs an invoice API. Support can find the logs for a successful `GET /invoices/42`, but not for a request that Spring Security rejected. Both requests reached the same application. Only one reached the code that set the request ID.

That code lives in a Spring MVC interceptor: a hook that runs around a handler selected by Spring MVC. It is a good place to read an annotation on the selected controller method. It is too late to identify a request that Spring Security has already rejected.

The team moves request identification to a servlet filter: a hook that can run before a request reaches the servlet that handles it. Now an authentication failure can carry a request ID. The interceptor stays where it is and records which invoice operation MVC actually selected.

An export endpoint exposes one last distinction. It returns a `Callable`, a task that Spring MVC can run on another thread. The first thread leaves while the export is still running, so logging “request complete” when that thread comes back out of the filter gives support the wrong timing.

**A servlet filter wraps a container dispatch, while a Spring MVC interceptor wraps the handling of a request after MVC has selected a handler.**

## Choose the Boundary First

A *dispatch* is one pass through the servlet container’s routing machinery. The container starts with a `REQUEST` dispatch for an incoming HTTP request. It can later make an `ASYNC` dispatch to resume asynchronous processing or an `ERROR` dispatch to render an error. One HTTP request can therefore produce more than one pass, and those passes need not use the same thread.

A filter is a Jakarta Servlet component. The container decides whether to include it in a dispatch based on its registration: the URL or servlet mapping, the dispatch type, and its position in the filter chain. A filter can call `FilterChain.doFilter` to continue, pass a wrapped request or response, or produce a response without continuing. An early filter sees an incoming path, but it does not yet know which MVC method, if any, will handle it.

An interceptor is attached to a Spring MVC handler chain. A *handler* is the object MVC chooses to process the request; for an annotated controller, MVC represents the selected method and its bean as a `HandlerMethod`. Interceptors can also run for handlers that are not controller methods, such as MVC’s static resource handler. Check the handler type rather than assuming it.

```mermaid
flowchart TD
    A["Servlet dispatch"] --> B["Request ID filter"]
    B --> C["Security filter"]
    C -->|"Reject"| D["Security response"]
    C -->|"Continue"| E["DispatcherServlet"]
    E -->|"Handler found"| F["MVC interceptor"]
    E -->|"No handler found"| G["MVC not-found handling"]
    F -->|"Continue"| H["Selected handler"]
    F -->|"Stop"| I["Interceptor response"]
```
1. **Servlet dispatch** enters the container’s chain. **Request ID filter** runs first in this application’s registration order, so it can attach an ID before a later filter makes a decision.
2. **Request ID filter** continues to **Security filter**. On **Reject**, **Security response** ends this pass without a call to `DispatcherServlet`. The earlier filter can still see the response on its way back out.
3. On **Continue**, **Security filter** lets the request reach **DispatcherServlet**. On **Handler found**, MVC can invoke **MVC interceptor** if the selected chain includes it. On **No handler found**, MVC follows **MVC not-found handling** without that chain. A missing static resource is different: MVC may select a resource handler that subsequently reports it is missing.
4. **MVC interceptor** returns true to **Continue** processing through MVC to **Selected handler**, with argument resolution in between for a controller method. On **Stop**, the interceptor returns false and owns **Interceptor response** if the response is not already handled.

Ask what information the decision needs. For an ID on a security rejection, you need a filter that runs before security. To label a metric with the selected controller operation, you need handler selection to have happened. To decide whether a caller may read invoice `42`, use Spring Security and an authorization rule that checks access to the invoice; neither a request ID nor an operation annotation is a permission check.

**Key points**
- Choose a filter for work that must happen before MVC or outside it.
- Choose an interceptor when the selected handler is part of the input.
- Confirm both registration order and dispatch types before making coverage promises.

## Build the Invoice Example

Use `spring-boot-starter-webmvc` for this example. Put the classes in `com.example.invoices`, under your Boot application’s component scan. With Spring Security configured, the filter registration below puts the ID filter ahead of Boot’s default security filter registration. If your application changes filter ordering, verify that relationship rather than relying on the default.

The ID is generated by the server and kept as a request attribute, which is server-side data attached to the servlet request. The response header lets support find the ID without exposing internal logs to the caller. The code uses the SLF4J mapped diagnostic context, or MDC, a logging context associated with the current thread. It restores the previous value in `finally` so the thread cannot carry this request’s ID into unrelated work.

```java
package com.example.invoices;

import java.io.IOException;
import java.util.UUID;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

import org.slf4j.MDC;
import org.springframework.web.filter.OncePerRequestFilter;

public final class RequestIdFilter extends OncePerRequestFilter {

    public static final String ATTRIBUTE = "com.example.invoices.RequestIdFilter.id";
    public static final String HEADER = "X-Request-Id";
    public static final String MDC_KEY = "requestId";

    @Override
    protected boolean shouldNotFilterAsyncDispatch() {
        return false; // Bind the same ID on a resumed MVC dispatch.
    }

    @Override
    protected void doFilterInternal(
            HttpServletRequest request,
            HttpServletResponse response,
            FilterChain chain) throws ServletException, IOException {

        String requestId = (String) request.getAttribute(ATTRIBUTE);
        if (requestId == null) {
            requestId = UUID.randomUUID().toString();
            request.setAttribute(ATTRIBUTE, requestId);
        }

        response.setHeader(HEADER, requestId);
        String previous = MDC.get(MDC_KEY);
        MDC.put(MDC_KEY, requestId);
        try {
            chain.doFilter(request, response);
        }
        finally {
            if (previous == null) {
                MDC.remove(MDC_KEY);
            }
            else {
                MDC.put(MDC_KEY, previous);
            }
        }
    }
}
```

Define an operation label as a runtime annotation. It names the work in a bounded vocabulary, such as `invoice.read`, rather than using a unique invoice ID as a metric label. The interceptor below logs the name and the server-generated request ID. It records the operation on the initial controller dispatch only; that is a choice for this log, not a general rule for interceptors.

```java
package com.example.invoices;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

@Target(ElementType.METHOD)
@Retention(RetentionPolicy.RUNTIME)
public @interface InvoiceOperation {

    String value();
}
```

```java
package com.example.invoices;

import jakarta.servlet.DispatcherType;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.web.method.HandlerMethod;
import org.springframework.web.servlet.HandlerInterceptor;

public final class InvoiceOperationInterceptor implements HandlerInterceptor {

    private static final Logger LOGGER =
            LoggerFactory.getLogger(InvoiceOperationInterceptor.class);

    @Override
    public boolean preHandle(
            HttpServletRequest request, HttpServletResponse response, Object handler) {

        if (request.getDispatcherType() == DispatcherType.REQUEST
                && handler instanceof HandlerMethod method) {
            InvoiceOperation operation =
                    method.getMethodAnnotation(InvoiceOperation.class);
            if (operation != null) {
                LOGGER.info("Selected operation={} requestId={}", operation.value(),
                        request.getAttribute(RequestIdFilter.ATTRIBUTE));
            }
        }
        return true;
    }
}
```

Register the filter and interceptor separately. `FilterRegistrationBean` describes the container mapping. `WebMvcConfigurer.addInterceptors` describes MVC’s mapping. Do not also publish a second `RequestIdFilter` as a scanned component; this registration already owns its instance.

```java
package com.example.invoices;

import java.util.EnumSet;

import jakarta.servlet.DispatcherType;

import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.Ordered;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

@Configuration(proxyBeanMethods = false)
public class InvoiceWebConfiguration implements WebMvcConfigurer {

    @Bean
    FilterRegistrationBean<RequestIdFilter> requestIdFilterRegistration() {
        var registration = new FilterRegistrationBean<>(new RequestIdFilter());
        registration.setName("requestIdFilter");
        registration.addUrlPatterns("/*");
        registration.setDispatcherTypes(
                EnumSet.of(DispatcherType.REQUEST, DispatcherType.ASYNC));
        registration.setAsyncSupported(true);
        registration.setOrder(Ordered.HIGHEST_PRECEDENCE + 10);
        return registration;
    }

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(new InvoiceOperationInterceptor())
                .addPathPatterns("/invoices/**");
    }
}
```

The controller returns a small JSON object so you can watch both the synchronous and asynchronous paths without setting up a database. Returning a `Callable` demonstrates the handoff; this sample does not perform an export or create a reason to make a trivial endpoint asynchronous.

```java
package com.example.invoices;

import java.util.Map;
import java.util.concurrent.Callable;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/invoices")
public class InvoiceController {

    @InvoiceOperation("invoice.read")
    @GetMapping("/{invoiceId}")
    public Map<String, Long> read(@PathVariable("invoiceId") long invoiceId) {
        return Map.of("invoiceId", invoiceId);
    }

    @InvoiceOperation("invoice.export")
    @GetMapping("/{invoiceId}/export")
    public Callable<Map<String, Long>> export(@PathVariable("invoiceId") long invoiceId) {
        return () -> Map.of("invoiceId", invoiceId);
    }
}
```

```mermaid
flowchart LR
    A["InvoiceWebConfiguration"] --> B["Request ID filter registration"]
    B --> C["REQUEST and ASYNC"]
    A --> D["MVC interceptor registration"]
    D --> E["Invoice path match"]
    E --> F["Operation annotation check"]
```
1. **InvoiceWebConfiguration** supplies **Request ID filter registration**. Boot uses it to register the filter with the servlet container.
2. **Request ID filter registration** selects **REQUEST and ASYNC** for `/*`. This makes the filter eligible for the initial dispatch and the resumed dispatch, but not a separate `ERROR` dispatch.
3. **InvoiceWebConfiguration** also supplies **MVC interceptor registration** through MVC’s configurer callback. It does not add another servlet filter.
4. **MVC interceptor registration** restricts the interceptor to **Invoice path match**. When MVC includes it in the selected chain, the interceptor performs **Operation annotation check** only for an initial dispatch with a controller method. Without the annotation, it continues without the operation log.

**Key points**
- Put a request ID on the request as data; bind it to a logging thread only for that thread’s work.
- Set both container dispatch mappings and the filter’s async policy when you need async redispatch coverage.
- Use path matching to narrow interceptor scope and a handler type check to interpret metadata safely.

## Under the Hood

At startup, Boot applies the servlet registrations to the embedded container’s `ServletContext`. The container retains the filter instance and its mapping. In a separate startup path, MVC invokes `WebMvcConfigurer.addInterceptors` and retains the registered interceptor. Because the registration specifies a path, MVC represents it as a `MappedInterceptor`, which combines an interceptor with rules for when it belongs in a handler chain. These components are reused across requests. Request IDs and request-specific timing do not belong in fields on either component.

MVC also initializes `RequestMappingHandlerMapping`, a strategy that finds annotated controller methods. It detects the controller mappings and keeps mapping metadata and `HandlerMethod` entries in its registry. `DispatcherServlet` keeps ordered lists of strategies, including handler mappings and handler adapters. A *handler adapter* knows how to invoke a particular kind of handler. For `HandlerMethod`, the adapter is `RequestMappingHandlerAdapter`. The registry is built at startup; which entry wins for `/invoices/42` is decided per dispatch.

```mermaid
sequenceDiagram
    participant C as Tomcat
    participant F as ID filter
    participant D as Dispatcher
    participant M as Mapping
    participant H as Handler chain
    C->>F: Call doFilter
    F->>C: Continue container chain
    C->>D: Invoke servlet
    D->>M: Find handler for request
    M-->>D: Return handler chain
    D->>H: Run preHandle callbacks
    H-->>D: Continue
    D->>D: Invoke adapter and write body
    D->>H: Run postHandle callbacks
    D->>H: Run afterCompletion callbacks
    D-->>C: Return from servlet
    C-->>F: Return through filter chain
    F-->>C: Restore MDC and return
```
1. **Tomcat** calls **ID filter** through the container chain for this synchronous request. **ID filter** initializes or retrieves the request ID, binds it to the current thread, and continues the chain. The continuation runs inside the original call stack.
2. **Tomcat** invokes **Dispatcher**, the `DispatcherServlet`, once the remaining filters let the request through. The diagram omits those filters so the MVC sequence is visible.
3. **Dispatcher** asks **Mapping**, here `RequestMappingHandlerMapping`, to find a handler. **Mapping** returns **Handler chain**, a `HandlerExecutionChain` that holds the chosen handler and the interceptors that apply to this dispatch.
4. **Dispatcher** asks **Handler chain** to run `preHandle`. Each successful callback allows the chain to continue. **Handler chain** returns control to **Dispatcher** with permission to proceed.
5. **Dispatcher** invokes the adapter. For this endpoint, the adapter resolves `invoiceId`, calls the controller, and writes the JSON through MVC’s return-value handling before returning.
6. **Dispatcher** asks **Handler chain** to run `postHandle`, then `afterCompletion` on this successful synchronous path. The callbacks unwind in reverse interceptor order.
7. **Dispatcher** returns to **Tomcat**. The container chain returns through **ID filter**, whose `finally` restores the thread’s previous MDC value before control returns to **Tomcat**.

In embedded Tomcat, `ApplicationFilterChain` calls the filters and eventually the servlet. `OncePerRequestFilter.doFilter` is the entry point in the example, not `doFilterInternal`. The base class checks whether to skip the dispatch and uses a request attribute as an already-filtered marker around the call to `doFilterInternal`. It removes that marker when the call unwinds. That marker is separate from `RequestIdFilter.ATTRIBUTE`: the former guards execution, while the latter carries the same identifier into a later dispatch. The name `OncePerRequestFilter` does not promise one invocation of your hook for the entire HTTP exchange.

Inside `DispatcherServlet.doDispatch`, the servlet asks its handler mappings in order until one returns a chain. `AbstractHandlerMapping` builds the chain and includes the interceptors that apply to the request. `HandlerExecutionChain.applyPreHandle` walks its list forward and records the last interceptor that successfully returned true. This index is why MVC can clean up a partially entered chain: if the third interceptor returns false, only the second and first receive `afterCompletion`, in that order. The interceptor returning false does not receive its own `afterCompletion` for that pass.

After `preHandle` succeeds, `RequestMappingHandlerAdapter` invokes the controller through `ServletInvocableHandlerMethod`. MVC’s argument resolvers turn the selected path variable into a `long`. Its return-value handling sees the response-body semantics of `@RestController`; `RequestResponseBodyMethodProcessor` delegates to an HTTP message converter to serialize the returned map. `postHandle` runs after the adapter returns on the normal synchronous path. For a view-based handler it can run before view rendering, but for this JSON endpoint it is already too late to assume you can change the body or add headers to an uncommitted response.

If adapter invocation or handler processing throws, `DispatcherServlet` can ask its `HandlerExceptionResolver` strategies to turn the exception into a response. An exception handled that way is not passed to the interceptor as an unresolved failure: `afterCompletion` can receive a null exception even when the client got a `400` or `500`. An exception that escapes a servlet filter is outside that MVC resolution path. Do not infer response outcome solely from the exception passed to an interceptor.

The export takes a different route through the same classes. `CallableMethodReturnValueHandler` hands the task to `WebAsyncManager`. MVC starts servlet asynchronous processing, which lets the initial dispatch return without completing the response. On that pass, MVC skips the normal `postHandle` and `afterCompletion` sequence and invokes `afterConcurrentHandlingStarted` on interceptors that implement `AsyncHandlerInterceptor`. An interceptor that bound thread-local state can clean up the initial thread there. The filter’s `finally` still runs on the initial thread.

The executor thread that runs the `Callable` is not executing the servlet filter chain. It does not acquire this filter’s MDC simply because the response will later resume in MVC. When the task produces a result, the async machinery requests a container redispatch. For a normal async completion, the resulting `ASYNC` dispatch enters the configured filter again, MVC selects the handler and runs `preHandle` again, and the adapter uses the saved result rather than calling the controller method a second time. The filter binds the same ID on the redispatch thread, then restores that thread’s prior value.

### See It Yourself

Run the sample on port `8080`. If security requires credentials, send valid credentials for the two successful calls, then repeat without them to observe your configured rejection.

```bash
curl -i http://localhost:8080/invoices/42
curl -i http://localhost:8080/invoices/42/export
```

Set breakpoints in `RequestIdFilter.doFilterInternal`, `DispatcherServlet.doDispatch`, `HandlerExecutionChain.applyPreHandle`, and `InvoiceController.export`. Inspect `request.getDispatcherType()`, `Thread.currentThread().getName()`, and the request ID attribute. The synchronous call stays on the original thread. On the export call, step into the returned task or place a breakpoint in its body to see the executor thread; on redispatch, observe the same ID and no second call to `InvoiceController.export`. A pool may reuse the original container thread for redispatch, so use the dispatch type as evidence rather than requiring two different container thread names.

**Key points**
- The container builds a filter chain for the dispatch; MVC selects a handler and builds its interceptor chain within that dispatch.
- A controller response body can be written before `postHandle`; completion callbacks are not response-body hooks.
- Async execution separates the initial dispatch, executor work, and resumed dispatch.

## Keep It Correct Under Load

A timer around `chain.doFilter` measures elapsed time for that pass through the filter chain. In a synchronous request that can be useful, but it does not measure network delivery to the caller. In an asynchronous request the first pass can finish before the expensive work starts, and a timer for the resumed pass misses the wait in the executor queue and the task run time. Give the metric an honest name, such as dispatch duration. For exchange-level timing, use instrumentation that explicitly covers servlet asynchronous completion, including timeout and error paths.

```mermaid
sequenceDiagram
    participant I as Initial thread
    participant W as Worker
    participant R as Resume thread
    I->>W: Submit task with ID
    I->>I: Restore MDC and return
    W->>W: Run with explicit ID
    W->>R: Request async dispatch
    R->>R: Bind same ID and write result
    R->>R: Restore MDC
```
1. **Initial thread** submits the task to the executor with the request ID captured as data. Submission does not copy logging context, and the worker can start before the initial thread returns.
2. **Initial thread** restores its MDC and returns from the dispatch. The exchange is still open, so that return is not an exchange completion signal.
3. **Worker** runs with an explicit ID. In the corrected code below it logs the ID as a parameter, without putting anything in the worker’s MDC.
4. **Worker** produces the result. MVC’s async machinery asks the container for an async dispatch; **Resume thread** represents the container thread that takes it, not a thread directly called by the worker.
5. **Resume thread** binds the same ID when it enters the filter, and MVC writes the saved result. **Resume thread** restores its MDC as the chain exits, so another dispatch cannot inherit the value from this one.

Here is the wrong way to log from an async task. It asks the worker’s MDC for a value set on the initial servlet thread. Even a test in which the value happens to be present would not establish that the worker received the correct value for this request.

```java
package com.example.invoices;

import java.util.Map;
import java.util.concurrent.Callable;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;

public final class WrongExportTask {

    private static final Logger LOGGER = LoggerFactory.getLogger(WrongExportTask.class);

    public Callable<Map<String, Long>> create(long invoiceId) {
        return () -> {
            String requestId = MDC.get(RequestIdFilter.MDC_KEY); // Reads worker MDC.
            LOGGER.info("Exporting invoiceId={} requestId={}", invoiceId, requestId);
            return Map.of("invoiceId", invoiceId);
        };
    }
}
```

Instead, take the ID from the request attribute on the initial thread and pass the string into the task factory. For example, a controller method can declare a parameter annotated with `@RequestAttribute(RequestIdFilter.ATTRIBUTE)` and pass that value to `create`. This keeps the task independent of the servlet request object and makes the worker’s input explicit.

```java
package com.example.invoices;

import java.util.Map;
import java.util.concurrent.Callable;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public final class CorrelatedExportTask {

    private static final Logger LOGGER =
            LoggerFactory.getLogger(CorrelatedExportTask.class);

    public Callable<Map<String, Long>> create(long invoiceId, String requestId) {
        return () -> {
            LOGGER.info("Exporting invoiceId={} requestId={}", invoiceId, requestId);
            return Map.of("invoiceId", invoiceId);
        };
    }
}
```

If many downstream log calls need MDC, apply context propagation at the executor boundary and restore the worker’s previous state when the task ends. Do not try to solve propagation by storing the current ID in an interceptor field. A shared field can be overwritten by a second request while the first one is waiting on I/O. Likewise, clearing all MDC keys on exit can erase context set by an outer component; restore only the keys you changed.

Async also moves load rather than removing it. A slow invoice export still consumes worker capacity and can hold a database connection. If arrivals outpace completions, work queues up and latency grows even if the servlet threads look idle. Give expensive tasks a bounded execution policy, decide what the application should do when it cannot accept more work, and make queue wait visible separately from execution time. Avoid logging every body or attaching unbounded values such as invoice IDs to metric labels: payload copies consume heap, and high-cardinality metrics create a separate scaling problem in the monitoring system.

The filter intentionally does not opt into `ERROR` dispatches. Security may write a response directly, or an error path may involve the container’s error handling and a second dispatch. A response reset can remove an earlier header. If the contract requires the ID on container-rendered errors, test that path with the real container and configure `ERROR` handling deliberately. A normal response header test does not verify that contract.

**Key points**
- Treat dispatch duration, worker execution time, and exchange duration as different measurements.
- Pass correlation data into asynchronous tasks or propagate it at the executor boundary.
- Never store request-specific state in fields on shared filters or interceptors.
- Verify error responses with a running container if their headers are part of your contract.

## What Filters vs Interceptors Is NOT

A useful boundary tells you not only where to put code, but also which promises the code cannot make. The most expensive mistakes here come from assuming a hook has access to information or lifecycle events that belong to another layer.

```mermaid
flowchart TD
    A["What does the code need?"] --> B["Access decision"]
    A --> C["Response object before JSON"]
    A --> D["Java method calls outside MVC"]
    B --> E["Spring Security"]
    C --> F["ResponseBodyAdvice"]
    D --> G["Service or method boundary"]
```
1. **What does the code need?** is the selection question. Start with the event or data the code needs, not with the hook that is most familiar.
2. **Access decision** goes to **Spring Security**. Apply request-level rules where appropriate and enforce object-level authorization where the invoice and caller are known.
3. **Response object before JSON** goes to **ResponseBodyAdvice**, the MVC hook that can inspect or change a response body value before a selected HTTP message converter writes it.
4. **Java method calls outside MVC** go to a **Service or method boundary**, where the rule can apply to calls from an HTTP controller, a scheduled job, or a message consumer.

### Not an Authorization Boundary

An interceptor matching `/invoices/**` is not an authorization policy for invoice data. It runs only when MVC selects a chain to which the interceptor applies. Another endpoint or a non-HTTP code path may call the same service without running that interceptor. Even a correctly configured path match says nothing about whether the current user owns invoice `42`. Put HTTP access rules in a Spring Security `SecurityFilterChain` and enforce ownership where the application has the actual invoice and caller. An interceptor can record an operation label, but that label must not grant access.

### Not a Reliable Late Body Editor

`postHandle` is not a point where a JSON representation is still waiting to be serialized. For a controller returning a response body, conversion can already have written bytes or committed the response. A *committed* response is one whose status and headers have already been sent by the container and can no longer be changed. If you need to set a header independent of controller selection, do it in the filter before continuing the chain. If the header depends on the selected controller method, `preHandle` can set it before invocation. If the policy needs the actual body object, use the body advice hook rather than a late header or body rewrite.

### Not a General Java Method Hook

An interceptor does not run when one Java object calls another. Calling `InvoiceController.read` directly in a unit test will not run it, and invoking the same invoice service from a scheduled task will not run it either. Keep transport-specific observations, such as “MVC selected `invoice.read`,” in MVC. Put invariants, such as “only the invoice owner may see these details,” in a layer reached by every relevant caller.

**Key points**
- Do not use MVC interceptor coverage as proof of authorization coverage.
- Set headers before commitment and transform response objects before conversion.
- Keep rules that must apply without HTTP at a service or method boundary.

## Putting It All Together

The completed design gives support one identifier to search for while keeping two different facts separate: the servlet filter saw a dispatch, and MVC selected an operation. The first fact can be true without the second. The second does not mean the controller completed successfully; argument conversion, controller execution, or response writing can still fail.

```mermaid
flowchart TD
    A["Incoming invoice request"] --> B["Bind request ID"]
    B --> C["Apply security policy"]
    C -->|"Reject"| D["Return security response"]
    C -->|"Allow and map"| E["Record MVC operation"]
    E -->|"Synchronous"| F["Write invoice response"]
    E -->|"Asynchronous"| G["Run export task"]
    G --> H["Resume with same ID"]
    H --> F
```
1. **Incoming invoice request** reaches **Bind request ID**. The filter picks the ID, adds the response header, and binds the ID for the current dispatch thread.
2. **Bind request ID** continues to **Apply security policy**. On **Reject**, **Return security response** finishes the security path without selecting or logging an MVC invoice operation.
3. On **Allow and map**, security lets MVC choose a handler; for the sample’s mapped controller, **Record MVC operation** logs the annotation value. An allowed request with no matching invoice controller does not follow this branch.
4. On **Synchronous**, MVC can **Write invoice response** on the initial dispatch. On **Asynchronous**, MVC releases the initial dispatch and the executor can **Run export task**.
5. After the task completes normally, MVC can **Resume with same ID** on an async dispatch. MVC then reaches **Write invoice response** using the task’s saved result. The interceptor does not emit another initial-operation log.

Verify these promises at the boundaries that implement them. With a configured security policy that requires authentication, send an unauthenticated request and check both the rejection and the presence of its request ID, without an invoice operation log. Send an authenticated request to the read endpoint and check that the response ID and operation log agree. For the export, verify that the worker receives the explicit ID and that the resumed dispatch preserves it without duplicating the operation log. Use a running embedded server when the thing you are verifying is container registration, filter order, or redispatch behavior; directly calling a controller cannot establish any of those facts.

Use this design when you need application-specific correlation or handler metadata. If your platform already supplies a trustworthy correlation ID and emits exchange-level observations, do not add a second timer and ID scheme by reflex. Reuse the existing mechanism under its trust policy, and keep the MVC interceptor only if the selected-operation label answers a real operational question.

**Key points**
- Assign the ID before the earliest decision you need to correlate.
- Record handler metadata after selection, without confusing selection with success.
- Verify the rejected, synchronous, and asynchronous paths separately.
