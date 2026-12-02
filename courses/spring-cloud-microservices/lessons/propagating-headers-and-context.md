# Propagating Headers and Context

A customer opens order `42`. Order Service finds the order, then asks Pricing Service for a quote. The customer sees one screen, but the application makes two HTTP requests: one to Order Service and another from Order Service to Pricing Service.

When the quote comes back in the wrong language, the two services tell different stories. Order Service received `Accept-Language: fr-CA`. Pricing Service never saw that field, so it used its default language. An HTTP header is a named field on a request or response; the headers on the first request do not automatically appear on the second.

Support also has trouble connecting the two requests. Order Service can find its local log entry, but that entry contains nothing Pricing Service can search for. The language preference and the identifier used to connect the logs are both part of the request context: information needed to handle or understand the operation, apart from its main input, order `42`.

After the fix, Order Service accepts a supported language, generates a request ID it controls, and attaches both values when it calls Pricing Service. The two services log the same ID. Order Service does not forward the incoming cookies or credentials, because Pricing Service has no agreement to accept them.

**Context propagation is the deliberate transfer of selected information about an operation across a boundary, such as a new HTTP request or a handoff to another thread.**

## Decide What Travels

Start with the receiving service: what does it need to produce the right result? Pricing Service needs a language to localize the quote label. It does not need the browser’s session cookie. It can also use a request ID to help support find related log entries, but it must never use that ID to decide who may see an order.

An *ingress* is a point where a request enters a system. In this example, Order Service is the public ingress for order lookups. It creates a fresh `X-Request-Id` for each lookup that reaches the controller and returns it on the successful response. Pricing Service accepts the same ID from Order Service when it has the expected format. That format keeps the value bounded and easy to search; it does not prove who sent the request. Authentication, the process of verifying a caller’s identity, is a separate concern and is not implemented by this example.

The language contract is deliberately small. Order Service supports Canadian French (`fr-CA`) and US English (`en-US`). An HTTP client can give several language ranges with weights in `Accept-Language`; higher weights express stronger preferences. Order Service uses Java’s language lookup to select a supported tag. The application uses `en-US` if the header is missing or blank, Java’s parser rejects it, or Java’s lookup finds no match. The Java parser is not a strict validator for the HTTP header. Pricing Service receives only the selected tag, not the original list.

```mermaid
flowchart LR
    A["Browser request"] --> B["Order Service"]
    B -->|"1. Generate ID"| D["New request ID"]
    B -->|"2. Select language"| C["Selected language"]
    C --> E["Pricing request"]
    D --> E
    B -->|"On success"| F["Browser response"]
    D -->|"X-Request-Id"| F
```
1. **Browser request** reaches **Order Service** with the order number and, optionally, a language preference.
2. **Order Service** produces **New request ID** rather than trusting an ID chosen by the browser.
3. **Order Service** then produces **Selected language** by matching the preference against its supported tags or using the default.
4. **Selected language** becomes the `Accept-Language` header on **Pricing request**, so Pricing Service can localize the quote.
5. **New request ID** becomes `X-Request-Id` on **Pricing request**, so the services can connect their log entries.
6. On success, **Order Service** includes the same ID in **Browser response**, so a customer can give it to support.

This is an allowlist: data travels only when the sender names it explicitly. The allowlist belongs to the destination contract. A different service might need the request ID but not a language, or might be outside your organization and need neither. The fact that you know a value does not mean every downstream service should receive it.

**Key points**
- Start with what the receiver needs, not what the caller happened to send.
- Select and normalize a language at the public boundary.
- A request ID helps connect logs; it does not verify identity.

## Pass Context Through the Client

Use Spring MVC, Spring’s servlet-based web framework, to read the incoming header. Use `RestClient`, Spring’s synchronous HTTP client, to make the outgoing call. Synchronous means the code waits for the remote response before continuing. Both apps use `spring-boot-starter-webmvc`; Order Service also uses `spring-boot-starter-restclient`.

The examples are files in two separate applications. Each application has its own Spring Boot entry point and scans its own package. First, give Order Service a small, immutable `CallContext`: once created, its request ID and language do not change. This object is an ordinary Java argument, not a Spring bean. A bean is an object the Spring container creates or manages; a request-specific value does not need to become one.

```java
package com.example.orders;

import java.util.List;
import java.util.Locale;
import java.util.Locale.LanguageRange;
import java.util.UUID;

public record CallContext(UUID requestId, String languageTag) {

    public static final String REQUEST_ID_HEADER = "X-Request-Id";

    private static final String DEFAULT_LANGUAGE = "en-US";
    private static final List<String> SUPPORTED_LANGUAGES =
            List.of("fr-CA", DEFAULT_LANGUAGE);

    public static CallContext fromPublicRequest(String acceptLanguage) {
        return new CallContext(UUID.randomUUID(), selectLanguage(acceptLanguage));
    }

    private static String selectLanguage(String acceptLanguage) {
        if (acceptLanguage == null || acceptLanguage.isBlank()) {
            return DEFAULT_LANGUAGE;
        }

        try {
            String match = Locale.lookupTag(
                    LanguageRange.parse(acceptLanguage), SUPPORTED_LANGUAGES);
            return match == null ? DEFAULT_LANGUAGE : match;
        } catch (IllegalArgumentException invalidLanguageHeader) {
            return DEFAULT_LANGUAGE;
        }
    }
}
```

Configure the Pricing Service destination in Order Service’s `application.yml`. This example uses a fixed local address so the relationship between a destination and its headers is visible. The same allowlist applies if you later use a client that resolves a service name to an instance.

```yaml
pricing:
  base-url: "http://localhost:8081"
```

The client builds a new request and sets exactly the two application headers in the contract. `set` chooses one value for each header; it does not append another value to an existing list. `PricingQuote` describes the JSON response Order Service expects. The two services can declare their own types as long as they agree on the wire format, meaning the field names and values exchanged over HTTP.

```java
package com.example.orders;

import java.util.Objects;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpHeaders;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
public final class PricingClient {

    private final RestClient client;

    public PricingClient(
            RestClient.Builder builder,
            @Value("${pricing.base-url}") String baseUrl) {
        this.client = builder.baseUrl(baseUrl).build();
    }

    public PricingQuote quote(long orderId, CallContext context) {
        PricingQuote quote = client.get()
                .uri("/quotes/{orderId}", orderId)
                .headers(headers -> {
                    headers.set(CallContext.REQUEST_ID_HEADER,
                            context.requestId().toString());
                    headers.set(HttpHeaders.ACCEPT_LANGUAGE,
                            context.languageTag()); // Send the selected tag only.
                })
                .retrieve()
                .body(PricingQuote.class);

        return Objects.requireNonNull(quote, "Pricing response has no body");
    }

    public record PricingQuote(long orderId, String label) {
    }
}
```

The controller maps `GET /orders/42/quote` to a method. `@RequestHeader` asks Spring MVC to supply the language header as an argument. The method creates the context, logs the ID, and passes the object to the client. On success, it returns the same ID and the language of the response in `Content-Language`.

```java
package com.example.orders;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

@RestController
public final class OrderQuoteController {

    private static final Logger LOG =
            LoggerFactory.getLogger(OrderQuoteController.class);

    private final PricingClient pricingClient;

    public OrderQuoteController(PricingClient pricingClient) {
        this.pricingClient = pricingClient;
    }

    @GetMapping("/orders/{orderId}/quote")
    public ResponseEntity<PricingClient.PricingQuote> quote(
            @PathVariable("orderId") long orderId,
            @RequestHeader(name = HttpHeaders.ACCEPT_LANGUAGE, required = false)
            String acceptLanguage) {
        CallContext context = CallContext.fromPublicRequest(acceptLanguage);
        LOG.info("Looking up quote orderId={} requestId={}",
                orderId, context.requestId());

        PricingClient.PricingQuote quote = pricingClient.quote(orderId, context);
        return ResponseEntity.ok()
                .header(CallContext.REQUEST_ID_HEADER, context.requestId().toString())
                .header(HttpHeaders.CONTENT_LANGUAGE, context.languageTag())
                .body(quote);
    }
}
```

Set `server.port: 8081` in Pricing Service’s own `application.yml`. The receiving controller treats the ID as optional diagnostic data so a direct call without one still works. It accepts the standard 36-character hyphenated UUID form case-insensitively and logs valid IDs in lowercase. It logs `missing` or `invalid` for other inputs without echoing the raw value. The quote label is deliberately simple so you can see exactly where the language affects the result.

```java
package com.example.pricing;

import java.util.UUID;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpHeaders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

@RestController
public final class QuoteController {

    private static final Logger LOG = LoggerFactory.getLogger(QuoteController.class);

    @GetMapping("/quotes/{orderId}")
    public Quote quote(
            @PathVariable("orderId") long orderId,
            @RequestHeader(name = "X-Request-Id", required = false) String requestId,
            @RequestHeader(name = HttpHeaders.ACCEPT_LANGUAGE, required = false)
            String languageTag) {
        LOG.info("Creating quote orderId={} requestId={}",
                orderId, requestIdForLog(requestId));

        String label = "fr-CA".equalsIgnoreCase(languageTag)
                ? "Devis estimatif"
                : "Estimated quote";

        return new Quote(orderId, label);
    }

    private static String requestIdForLog(String requestId) {
        if (requestId == null) {
            return "missing";
        }
        if (requestId.length() != 36) {
            return "invalid";
        }

        try {
            String canonical = UUID.fromString(requestId).toString();
            return canonical.equalsIgnoreCase(requestId) ? canonical : "invalid";
        } catch (IllegalArgumentException invalidRequestId) {
            return "invalid";
        }
    }

    public record Quote(long orderId, String label) {
    }
}
```

```mermaid
flowchart LR
    A["OrderQuoteController"] --> B["CallContext"]
    B --> C["PricingClient"]
    C --> D["QuoteController"]
    D --> E["Quote record"]
    E -->|"Pricing MVC serializes"| G["Quote JSON"]
    G -->|"Order RestClient decodes"| H["Decoded PricingQuote"]
    H -->|"OrderQuoteController builds response"| F["Order response"]
```
1. **OrderQuoteController** turns the incoming language preference into a **CallContext** containing the selected tag and a new request ID.
2. **CallContext** is passed to **PricingClient** as an argument. The client does not have to look up the active servlet request.
3. **PricingClient** writes those two values to a fresh request and sends it to **QuoteController**.
4. **QuoteController** logs the normalized ID or a fixed marker, picks the label, and returns a **Quote record**. Pricing Service’s MVC message converter serializes it as **Quote JSON**.
5. Order Service’s `RestClient` decodes **Quote JSON** into a **Decoded PricingQuote**. **OrderQuoteController** builds **Order response** with the quote, the request ID, and the selected language.

This example adds the request ID to successful responses. If your support workflow promises an ID for failures too, arrange for a servlet filter to create it and set the response header before delegating to MVC. A filter wraps request handling; a controller that sets a header only after a remote call succeeds cannot add it when that call throws.

**Key points**
- Pass request-specific values as immutable arguments.
- Configure the destination once and set the allowed headers per call.
- A controller that sets a response header after a downstream call covers only the successful path.

## Under the Hood

### What Startup Builds

Spring MVC’s `RequestMappingHandlerMapping` discovers controller methods with request mappings. It records which method handles a given path and HTTP method. `RequestMappingHandlerAdapter` provides the machinery for invoking such methods, including argument resolvers that turn parts of the HTTP request into Java arguments.

Spring Boot supplies a configured `RestClient.Builder` in Order Service. The `PricingClient` constructor sets its base URL and calls `build()` while Spring creates the client bean. The resulting client can be shared across requests; the builder is mutable and is not where you put request-specific headers. A fixed `X-Request-Id` on the builder would be reused by calls that do not set their own ID. The per-call header in this example takes precedence.

The mappings and client configuration are available before the example handles a request. The order number, incoming headers, `CallContext`, and outgoing headers exist per call. Keeping those lifetimes distinct is what lets a singleton bean, one shared instance in the application context, serve two requests without mixing their data.

### What One Request Does

```mermaid
sequenceDiagram
    participant Web as DispatcherServlet
    participant MVC as MVC handler adapter
    participant Order as Order controller
    participant Wrapper as PricingClient
    participant Client as RestClient
    participant Price as Pricing service
    Web->>MVC: Invoke mapped handler
    MVC->>Order: Pass order number and raw Accept-Language
    Order->>Wrapper: Pass order number and CallContext
    Wrapper->>Client: Set headers and call body(...)
    Client->>Price: GET quote with headers
    Price-->>Client: Return quote JSON
    Client-->>Wrapper: Return decoded quote
    Wrapper-->>Order: Return non-null quote
    Order-->>MVC: Return response entity
    MVC->>ServletResponse: Write status, headers, and JSON body
    MVC-->>Web: Return with no view to render
```
1. **DispatcherServlet** asks MVC’s routing machinery for the handler that matches `GET /orders/42/quote`, then hands that handler to **MVC handler adapter**.
2. **MVC handler adapter** resolves the path variable and incoming language header before calling **Order controller**. No outgoing request has been created at this point.
3. **Order controller** generates a request ID and selects a language, then calls the wrapper around **RestClient**, which sets the outgoing headers and requests a decoded response body.
4. **RestClient** delegates to its request factory and HTTP transport to send the quote request to **Pricing service**. The order number is in the path; the selected language and ID are in the header fields.
5. **Pricing service** processes the request on its own servlet thread and returns the quote as JSON. It never receives the Java `CallContext` object.
6. **RestClient** reads the successful response through a message converter and returns the decoded quote to **PricingClient**, which rejects a missing body and returns the non-null quote to **Order controller**. A message converter translates between an HTTP body and a Java value.
7. **Order controller** wraps the quote and response headers in a `ResponseEntity` and returns it to **MVC handler adapter**.
8. **MVC handler adapter** handles that return value and writes the status, headers, and JSON body to the servlet response. Control then returns to **DispatcherServlet**.

On the incoming side, `DispatcherServlet.doDispatch` coordinates handler selection and invocation. `RequestMappingHandlerAdapter` uses `ServletInvocableHandlerMethod` to invoke the controller. In this example, `PathVariableMethodArgumentResolver` supplies the order number, and `RequestHeaderMethodArgumentResolver` reads `Accept-Language` using Spring’s web request abstraction backed by the servlet request. By the time the Java method starts, the framework has already resolved both parameters.

On the outgoing side, `client.get().uri(...)` prepares a new request specification. The consumer passed to `headers(...)` edits that request’s `HttpHeaders`, a structure that can hold several values under one case-insensitive field name. The call to `retrieve()` supplies a response specification; `body(PricingQuote.class)` triggers execution and body extraction. The configured `ClientHttpRequestFactory` creates a `ClientHttpRequest`; its `execute()` sends the request and yields a `ClientHttpResponse`. Spring’s message conversion then decodes the JSON into the record. With default status handling, a downstream `4xx` or `5xx` produces an exception rather than a quote.

The header transfer is possible because the transport serializes header names and values onto the new HTTP request. There is no step where the transport consults the incoming servlet request. If you omit `headers.set(HttpHeaders.ACCEPT_LANGUAGE, ...)`, the original browser preference does not reappear later in the call stack.

While Pricing Service works, Order Service’s calling thread waits for the synchronous HTTP operation to finish. Pricing Service has its own request and thread; it does not share the Order Service thread’s local variables. On the return path, MVC’s `HttpEntityMethodProcessor` handles the controller’s `ResponseEntity`, applies its headers and status, and writes the body through a message converter.

### See It Yourself

Start Order Service on port `8080` and Pricing Service on `8081`. Call the public endpoint with a preferred language and an ID you chose:

```bash
curl -i \
  -H 'Accept-Language: fr-CA, en-US;q=0.5' \
  -H 'X-Request-Id: browser-supplied-id' \
  http://localhost:8080/orders/42/quote
```

Look for `Content-Language: fr-CA`, a newly generated UUID in `X-Request-Id`, and `Devis estimatif` in the body. Find that UUID in both services’ `INFO` logs. In a debugger, set breakpoints in `RequestHeaderMethodArgumentResolver.resolveName`, the lambda passed to `PricingClient`’s `headers(...)` call, and `QuoteController.quote`. Watch the raw language list become a Java argument in Order Service, the selected tag enter the outgoing header map, and the single tag arrive in Pricing Service.

**Key points**
- Startup builds the routes and client configuration, not the data for any particular call.
- MVC resolves incoming headers; `RestClient` sends the separate outgoing header map.
- A synchronous call occupies the calling thread until it completes or fails.

## Keep the Boundary Safe Under Load

An HTTP request can carry a session cookie, an `Authorization` credential, a custom token, or a header used by an internal proxy. Those values may arrive together with an innocent preference such as `Accept-Language`. Their presence is not permission to disclose them to a new destination.

Here is the wrong approach. `HttpHeaders` contains the incoming header names and values, and the blanket copy makes every one of them eligible for transmission. The example does not depend on whether a particular HTTP transport suppresses some restricted headers: a transport restriction is not your application’s disclosure policy.

```java
package com.example.orders;

import org.springframework.http.HttpHeaders;
import org.springframework.web.client.RestClient;

public final class CopyAllHeadersPricingClient {

    private final RestClient client;

    public CopyAllHeadersPricingClient(RestClient client) {
        this.client = client;
    }

    public PricingClient.PricingQuote quote(long orderId, HttpHeaders incoming) {
        return client.get()
                .uri("/quotes/{orderId}", orderId)
                .headers(outgoing -> outgoing.putAll(incoming)) // Wrong: copies secrets too.
                .retrieve()
                .body(PricingClient.PricingQuote.class);
    }
}
```

The right approach is `PricingClient`: it accepts `CallContext`, not a copy of the inbound request, and supplies only the two agreed headers. A client interceptor is code that runs around an outgoing HTTP exchange. It can be useful when several methods on the same client share a policy, but attaching a blanket interceptor to a builder used for many destinations widens the places that policy applies. Keep the destination and policy together, whether the header code lives in a method or in an interceptor.

Context can also get lost *within* one process. An executor runs work on a thread it manages. A `ThreadLocal` holds a separate value for each thread; setting one on a servlet thread does not set it on a worker thread. SLF4J’s mapped diagnostic context, or MDC, supplies named values that a logging implementation can add to log lines. Do not use a logging context as your client’s source of required request headers.

```mermaid
flowchart LR
    A["Request thread"] --> B["Logging context only"]
    A --> C["Immutable CallContext"]
    B --> D["Worker without caller values"]
    C --> E["Worker with explicit values"]
    E --> F["Pricing request"]
```
1. **Request thread** may populate **Logging context only**, which helps format logs on that thread but does not make application inputs available everywhere.
2. **Request thread** can instead pass an **Immutable CallContext** as data when submitting work.
3. **Logging context only** does not follow the task on an ordinary executor, leaving a **Worker without caller values**. A worker can also see stale values if previous work populated thread-local state and failed to clear it.
4. **Immutable CallContext** is captured by the submitted task, giving a **Worker with explicit values** the language and ID for this order.
5. **Worker with explicit values** calls the same client and creates the same **Pricing request** it would have created on the servlet thread.

For example, this method can be used from an application component with an injected, managed executor. The example shows the handoff, not a reason to move the existing synchronous controller call to another thread.

```java
package com.example.orders;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;

public final class AsyncPricingLookup {

    private final PricingClient pricingClient;
    private final Executor executor;

    public AsyncPricingLookup(PricingClient pricingClient, Executor executor) {
        this.pricingClient = pricingClient;
        this.executor = executor;
    }

    public CompletableFuture<PricingClient.PricingQuote> quote(
            long orderId, CallContext context) {
        return CompletableFuture.supplyAsync(
                () -> pricingClient.quote(orderId, context), executor); // Capture the values.
    }
}
```

Moving a blocking call to an executor moves the wait; it does not remove it. If Pricing Service slows down, waiting calls occupy workers longer. An unbounded task queue lets work pile up and increases latency and memory use; a bounded queue forces your application to handle saturation rather than quietly accumulating requests. Set timeouts on the actual HTTP client and choose how much concurrent work the dependency can accept. If you immediately wait for the future on the servlet thread, you can tie up both threads for one remote call.

Bound the data as well. The ID is fixed-size text, and the outgoing language is one of two known values. Enforce request-header size limits at the HTTP boundary so an oversized browser header can be rejected before the controller parses it. Log the fields you need, not full headers. Keep request IDs out of metrics labels: one label value per request creates too many distinct time series, even though those same IDs are useful in logs.

**Key points**
- Build outbound headers from an allowlist instead of copying and trying to redact.
- Pass context as data across thread handoffs; do not depend on the caller’s logging context.
- Moving blocking I/O to a worker does not reduce the downstream wait.

## What Context Propagation Is NOT

```mermaid
flowchart LR
    A["Outgoing request"] --> B["Operation context"]
    A --> C["Credential policy"]
    A --> D["Trace instrumentation"]
    A --> E["Business input"]
```
1. **Outgoing request** carries **Operation context**, such as the request ID used to connect log entries.
2. **Outgoing request** needs a separate **Credential policy** if the receiver requires proof of identity or permission.
3. **Outgoing request** may be observed by **Trace instrumentation**, which records and connects timed operations according to a tracing protocol.
4. **Outgoing request** carries **Business input** according to the endpoint contract; in this example the order number is part of the URL path.

### Not Credential Forwarding by Default

A credential is evidence a receiver can use to verify identity or permission. A bearer token, for example, can be used by whoever possesses it, subject to the receiver’s validation. A token’s audience identifies the service or resource it is intended for. A token that Order Service accepts is not necessarily one that Pricing Service should accept. If Pricing Service requires a credential, decide explicitly whether Order Service calls as itself or is allowed to act on behalf of the user. Neither decision follows from receiving an `Authorization` header.

### Not a Distributed Trace

A distributed trace connects timed units of work called spans across processes. A request ID connects log entries but does not describe which calls were nested, how long they took, or which spans were recorded. If you add tracing later, let the tracing instrumentation extract incoming trace context and inject outgoing trace context. Do not manufacture a `traceparent` value from `X-Request-Id`: a trace header has a protocol-defined format and carries information that a request ID does not.

### Not a Hidden Business Contract

The order number belongs in the route because it identifies the resource being requested. The language can live in a standard HTTP header because it selects how the response is presented. Do not bury an input such as a discount amount in a generic context map just to avoid changing a method signature. If the receiver cannot calculate the correct business result without it, give it a name and an explicit contract.

**Key points**
- Correlation does not grant access.
- A shared ID links logs; tracing records the structure and timing of work.
- Keep business inputs explicit and use headers with agreed meanings.

## Putting It All Together

Review propagation one outbound call at a time. For `GET /orders/42/quote`, Order Service owns the request ID and selects the language. Pricing Service consumes those values for diagnostics and presentation, respectively. Neither service extracts identity from them. That is a small enough contract to test directly.

```mermaid
flowchart TD
    A["Incoming order lookup"] --> C["Generate request ID"]
    C --> B["Accept or default language"]
    B --> H["Log request ID"]
    H --> D["Send allowed headers"]
    D --> E{"PricingClient returns a quote?"}
    E -->|"Yes"| F["Return quote and ID"]
    E -->|"No"| G["Let the exception propagate"]
```
1. **Incoming order lookup** enters Order Service with the order number and optional headers.
2. **Generate request ID** creates an ID controlled by Order Service.
3. **Accept or default language** chooses a supported tag or uses `en-US` if the header is absent or blank, the parser rejects it, or lookup finds no match.
4. **Log request ID** records the ID after the context factory returns.
5. **Send allowed headers** puts that ID and the selected language on the Pricing Service request without copying the browser’s other headers.
6. The next step depends on whether **PricingClient returns a quote** or throws.
7. On **Yes**, **Return quote and ID** sends the quote, its language, and the correlation ID to the caller.
8. On **No**, **Let the exception propagate** leaves error handling to the framework. A production API should define which error response it returns and how it includes the request ID.

When you test this contract, inspect the request that Pricing Service actually receives. A response assertion can prove that the label is French but cannot prove that cookies were dropped. In a local test, send a fake cookie and a caller-chosen ID. Assert that the downstream request has no cookie, has `Accept-Language: fr-CA`, and has the same generated ID as the successful response. Repeat without a language preference and expect `en-US`.

Then send two overlapping requests, one per language. Each downstream call should carry its own language and ID. This catches a lifetime error that sequential calls can miss: a shared mutable header map or a default header overwritten while another request is in flight. Finally, exercise a downstream error and check what the caller and support can actually see. If the ID is missing from the error response, either move response-ID ownership earlier in the request or document that the current contract covers success only.

You do not need a generic propagation framework for two fields and one destination. Explicit arguments and per-call header assignments are easy to read and test. When several calls repeat the same policy, centralize it for those destinations and keep the tests that prove what crosses the boundary and what stays behind.

**Key points**
- Test the outgoing headers, including the ones that must be absent.
- Exercise overlapping requests to catch shared mutable state.
- Define response-ID behavior for failures as well as successes.
