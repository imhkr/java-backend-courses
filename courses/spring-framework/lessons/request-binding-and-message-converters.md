# Request Binding and Message Converters

An order service accepts JSON. The first version of the endpoint took a `String`, parsed it with a Jackson `JsonMapper` inside the method, and returned a hand-built string. It passed the demo, and then it failed three ways in production.

A partner sent the same JSON with `Content-Type: text/plain`, and the endpoint accepted it, because nothing in the code said the body had to be JSON. Another partner sent truncated JSON. The manual parse threw an unhandled Jackson exception, so the client got a 500 while on-call saw the parser error in the logs. And a payload with an empty `customerId` was stored, because no constraint was ever applied.

The fix was not a bigger `try` block. The team deleted the manual parse and replaced it with a method that declares `@RequestBody PlaceOrderRequest`, `@Valid` and `consumes = application/json`. Spring now rejects the wrong media type with 415, malformed JSON with 400, and the blank field with a validation error instead of leaving those failures to controller code.

That replacement is what this lesson explains: where the media type is enforced, where the bytes become an object, where constraints run, and how the response is chosen and written.

**Request binding is the step where Spring MVC turns the bytes and headers of an HTTP request into the Java objects your parameters declare; message converters are the components that read a body's bytes into a value of a declared type and write a value back out as bytes.**

## The Resolver Chain That Chooses How to Bind

Every controller method parameter is described by a `MethodParameter`: its type, its annotations, its name, and where it sits in the signature. During startup, `RequestMappingHandlerMapping` discovers and registers controller methods. The adapter has an ordered list of `HandlerMethodArgumentResolver` implementations that determine which resolver supports a parameter and produce its value for the current request.

The list lives in `RequestMappingHandlerAdapter`, wrapped in a `HandlerMethodArgumentResolverComposite`. On a cache miss, the composite walks the list in registration order and caches the first resolver whose `supportsParameter` returns `true`. In the default order, the explicit `@RequestParam` and `@PathVariable` resolvers precede the explicit `@ModelAttribute` resolver, which precedes `@RequestBody`. `@RequestHeader` follows `@RequestBody`. Servlet request and response types and `HttpEntity` have type-based resolvers. Custom resolvers registered through `addArgumentResolvers` come before the broad simple-type and model-attribute fallbacks, but after the dedicated built-ins.

```mermaid
flowchart TD
    A["invokeAndHandle"] --> B["resolve MethodParameters left to right"]
    B --> C{"First supporting resolver, cached"}
    C --> D["RequestParamMethodArgumentResolver"]
    C --> E["PathVariableMethodArgumentResolver"]
    C --> F["RequestResponseBodyMethodProcessor"]
    C --> G["ServletModelAttributeMethodProcessor"]
    D --> I["WebDataBinder: convert named value"]
    E --> I
    F --> H["readWithMessageConverters"]
    H --> J["WebDataBinder: validate decoded value if requested"]
    G --> K["WebDataBinder: construct or bind model attribute, then validate if requested"]
```

1. `invokeAndHandle` is reached after the handler method has been selected; it now needs one value per parameter.
2. The loop takes parameters left to right, so an earlier parameter can throw before a later one is ever examined.
3. The composite asks each resolver `supportsParameter`, in registration order, and picks the first match.
4. `RequestParamMethodArgumentResolver` handles named request parameters. An unnamed `@RequestParam Map` goes to the dedicated map resolver. A second instance in fallback mode handles simple types such as `int` and `String` when no earlier resolver claims them.
5. `PathVariableMethodArgumentResolver` claims `@PathVariable`; the value comes from the URI template match, not from the body.
6. `RequestResponseBodyMethodProcessor` claims `@RequestBody`; it is the one that delegates to converters, in the step `readWithMessageConverters`.
7. `ServletModelAttributeMethodProcessor` handles explicit `@ModelAttribute` parameters and, in fallback mode, otherwise unclaimed non-simple parameters. It may reuse an existing model attribute or construct one, for example through a record's canonical constructor. A `WebDataBinder` handles construction or property binding and validates when requested.
8. Named-value resolvers use `WebDataBinder` for type conversion, not the model-attribute validation pass. Neither branch decodes a JSON body, but accessing servlet request parameters can cause the container to parse a form body.
9. On an ordinary servlet request, decoding a body for one parameter does not leave a replayable copy for a second `@RequestBody` parameter. Other paths, such as `HttpEntity` resolution and servlet form parsing, can also consume the body.

For the order DTO shown here, `@RequestBody` selects message conversion rather than model-attribute binding. Removing that annotation leaves an unclaimed complex parameter, so MVC attempts model-attribute binding and does not decode the JSON body. Avoid conflicting binding annotations: the first supporting resolver still wins.

The failing version from the opening looked like this:

```java
package com.example.binding;

import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.json.JsonMapper;

@RestController
public class ManualParseController {

    private final JsonMapper mapper;

    public ManualParseController(JsonMapper mapper) {
        this.mapper = mapper;
    }

    @PostMapping("/orders/manual")
    public String place(@RequestBody String rawBody) {
        PlaceOrderRequest request = mapper.readValue(rawBody, PlaceOrderRequest.class);
        return "accepted " + request.quantity();
    }
}
```

`StringHttpMessageConverter` can read a `String` from `text/plain` or `application/json` because its default media-type support includes `*/*`. With no JSON-only `consumes` condition, the controller receives the decoded text and parses it itself. The replacement lets the type and the annotations carry the contract:

```java
package com.example.binding;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Positive;

record PlaceOrderRequest(@NotBlank String customerId, @Positive int quantity) {
}
```

```java
package com.example.binding;

import jakarta.validation.Valid;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

import java.util.UUID;

@RestController
@RequestMapping(path = "/orders", produces = MediaType.APPLICATION_JSON_VALUE)
public class OrderController {

    @PostMapping(consumes = MediaType.APPLICATION_JSON_VALUE)
    @ResponseStatus(HttpStatus.CREATED)
    public OrderResponse place(@Valid @RequestBody PlaceOrderRequest request) {
        // no persistence in this lesson, so the id is generated here
        return new OrderResponse(UUID.randomUUID().toString(), request.customerId(), request.quantity());
    }
}
```

```java
package com.example.binding;

record OrderResponse(String orderId, String customerId, int quantity) {
}
```

The `consumes` attribute is checked during handler mapping, before any of this. A `text/plain` request never reaches the method; the dispatcher fails to find a matching mapping and `HttpMediaTypeNotSupportedException` becomes a 415. That is the enforcement the manual version lost.

**Key points**

- One resolver handles each parameter; the first supporting resolver in the composite wins.
- `@RequestBody` selects message conversion for this DTO; a successful read does not preserve a replayable copy for another parameter.
- `consumes` (reject early, 415) is a different mechanism from the converter (decode later, 400).

## Shaping the Response: Negotiation and Encoders

Writing is the same machinery reversed. The handler returns a value; a `HandlerMethodReturnValueHandler` decides what to do with it. For this `@RestController`'s ordinary DTO return value, implicit `@ResponseBody` selects `RequestResponseBodyMethodProcessor`, which calls `writeWithMessageConverters`. Specialized return types such as `ResponseEntity` have their own handlers.

Handler mapping can reject a request with 406 if `Accept` is incompatible with an explicit `produces` condition. For an ordinary non-null response body without a concrete preset `Content-Type`, return-value handling also negotiates a media type. It uses the mapping's advertised types if present; otherwise it derives them from eligible converters. By default, `ContentNegotiationManager` obtains the acceptable types from `Accept` via `HeaderContentNegotiationStrategy`.

```mermaid
flowchart TD
    A["ordinary non-null DTO return value"] --> B{"Concrete response Content-Type preset?"}
    B -- "yes" --> P["use preset media type"]
    P --> F
    B -- "no" --> C{"Accept compatible with advertised or inferred types?"}
    C -- "yes" --> D["select one media type"]
    C -- "no" --> E["HttpMediaTypeNotAcceptableException: 406"]
    D --> F{"First converter that canWrite selected type?"}
    F -- "yes" --> G["ResponseBodyAdvice, then write if body remains non-null"]
    F -- "none" --> H{"Media type advertised or preset?"}
    H -- "yes" --> I["HttpMessageNotWritableException: normally 500"]
    H -- "no" --> E
```

1. `handleReturnValue` receives the value and its `MethodParameter`, giving MVC the runtime class and declared type.
2. With a concrete preset `Content-Type`, MVC uses it directly. Otherwise it compares acceptable types with the mapping's advertised types or, in their absence, the types derived from the configured writers.
3. No compatible media type for this DTO means 406. Otherwise MVC considers quality and specificity and selects one media type.
4. MVC then walks the converter list for that media type. It does not retry all negotiated candidates when a writer declines.
5. The first eligible writer is selected. `ResponseBodyAdvice` can modify the object before the same writer serializes it.
6. If there is no eligible writer for an advertised or preset media type, MVC raises `HttpMessageNotWritableException`, normally resulting in 500 if the response is uncommitted.

That "first converter wins" rule explains a classic surprise. `StringHttpMessageConverter` is near the top of the default list and declares `text/plain` plus `*/*`, so a method returning `String` under `produces = application/json` writes the raw characters, not a JSON-quoted string. For a JSON contract, return a DTO and let the JSON converter encode it. For a plain-text contract, declare `produces = MediaType.TEXT_PLAIN_VALUE`.

Use the builder-based `configureMessageConverters` callback to add a custom converter while retaining the MVC defaults. If two writers can handle the same type and media type, verify their order. An endpoint that advertises only JSON does not start offering CSV merely because a CSV writer was registered.

```java
package com.example.binding;

import org.springframework.context.annotation.Configuration;
import org.springframework.http.converter.HttpMessageConverters;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

@Configuration
public class WebConfig implements WebMvcConfigurer {

    @Override
    public void configureMessageConverters(HttpMessageConverters.ServerBuilder builder) {
        builder.addCustomConverter(new CsvOrderHttpMessageConverter());
    }
}
```

**Key points**

- `produces` can reject an incompatible `Accept` at mapping time. Without a preset response type, writing also negotiates against advertised or inferred types.
- MVC selects a media type, then selects the first eligible writer for it.
- Add custom converters with the builder-based `configureMessageConverters` callback and retain the defaults.

## Under the Hood

At startup, MVC configures the message converters and supplies them to the adapter. `RequestMappingHandlerAdapter.afterPropertiesSet` initializes the default resolver and return-value handler composites if they were not already configured. At request time, the argument composite selects and caches a resolver on a cache miss; resolver selection and execution can inspect parameter annotations. Conversion, advice and validation still run against the current request.

The `@RequestBody` path in one picture:

```mermaid
sequenceDiagram
    participant C as Client
    participant D as DispatcherServlet
    participant A as RequestMappingHandlerAdapter
    participant V as ServletInvocableHandlerMethod
    participant R as RequestResponseBodyMethodProcessor
    participant X as JacksonJsonHttpMessageConverter
    participant B as WebDataBinder
    participant H as OrderController
    participant S as Servlet response
    C->>D: POST with JSON body
    D->>D: match consumes and produces
    D->>A: handle(request, response, handler)
    A->>V: invokeAndHandle
    V->>R: resolveArgument via resolver composite
    R->>R: select reader, then beforeBodyRead
    R->>X: read target value using Jackson
    X-->>R: decoded object
    R->>R: afterBodyRead and required-value check
    R->>B: validate decoded object
    B-->>R: no validation errors
    R-->>V: validated argument
    V->>H: invoke place
    H-->>V: OrderResponse
    V->>S: setStatus(201)
    V->>R: handleReturnValue via return-value composite
    R->>R: negotiate media type, select writer, run beforeBodyWrite
    R->>X: write response using Jackson
    X->>S: write via ServletServerHttpResponse
    S-->>C: 201 with JSON body
```

1. `DispatcherServlet.doDispatch` asks `getHandler` for a `HandlerExecutionChain`, which already matched `POST /orders` and its `consumes`.
2. It calls `handle` on the `RequestMappingHandlerAdapter` selected for that handler.
3. The adapter calls `invokeAndHandle`, which reaches `InvocableHandlerMethod.getMethodArgumentValues`.
4. For the `@RequestBody` parameter, the composite picks `RequestResponseBodyMethodProcessor.resolveArgument`.
5. For this argument, `resolveArgument` delegates body decoding to `readWithMessageConverters`.
6. `readWithMessageConverters` reads `Content-Type` from `ServletServerHttpRequest`; with no header it assumes `application/octet-stream`.
7. It probes for body content and scans the converter list for the first reader that supports the target type and media type.
8. For a nonempty body, applicable `beforeBodyRead` advice runs after reader selection, then the converter reads, then `afterBodyRead` can replace the decoded value. The empty-body path can instead call `handleEmptyBody`.
9. Here the selected `JacksonJsonHttpMessageConverter` uses a Jackson `ObjectReader` configured for the target type. After decoding or empty-body advice, MVC throws `HttpMessageNotReadableException` if the result is null and the parameter requires a value.
10. `readValue` binds JSON properties to the record's component names; it does not validate constraints and does not know your entities.
11. Jackson parsing and input-mapping failures are wrapped in `HttpMessageNotReadableException` with the original cause. An invalid Jackson target-type definition is instead reported as `HttpMessageConversionException`.
12. Back in `resolveArgument`, `@Valid` triggers binder validation of the decoded object with the configured validator. This signature has no immediately following `Errors` or `BindingResult`, so validation errors cause `MethodArgumentNotValidException`.
13. `InvocableHandlerMethod` uses the resolved values to reflectively invoke the controller method.
14. The returned `OrderResponse` goes to `handleReturnValue`, which calls `writeWithMessageConverters`.
15. `writeWithMessageConverters` selects the media type and `JacksonJsonHttpMessageConverter`, then calls applicable `ResponseBodyAdvice`. The converter sets the output headers and uses a Jackson `ObjectWriter` to serialize through `ServletServerHttpResponse`.
16. The 201 is already set at that point: `ServletInvocableHandlerMethod` applies `@ResponseStatus` after invoking the controller and before calling the return-value handler.

Inside the read step there is a small state machine worth naming:

For a POST that reaches the body processor:

```mermaid
stateDiagram-v2
    [*] --> InspectInput
    InspectInput --> SelectReader: resolve Content-Type and probe for bytes
    SelectReader --> BeforeRead: reader found and body nonempty
    SelectReader --> EmptyAdvice: reader found and body empty
    SelectReader --> CheckRequired: no reader, no Content-Type, and body empty (null, no advice)
    SelectReader --> Unsupported: otherwise no reader, 415
    BeforeRead --> Read: beforeBodyRead may replace the input
    Read --> BadRequest: unreadable JSON, 400
    Read --> AfterRead: read succeeds
    AfterRead --> CheckRequired: afterBodyRead may replace the value
    EmptyAdvice --> CheckRequired: handleEmptyBody may supply a value
    CheckRequired --> BadRequest: null result and value required, 400
    CheckRequired --> Done: absent value allowed
    CheckRequired --> Validate: non-null value
    Validate --> BadRequest: constraints fail for this signature, 400
    Validate --> Done: valid or validation not requested
    Done --> [*]
```

1. MVC resolves `Content-Type`, probes for bytes, and checks converter support for the target type and media type.
2. With a reader and a nonempty body, `beforeBodyRead` can replace the input passed to that reader. It does not choose the reader. A successful read is followed by `afterBodyRead`.
3. An empty body with a selected reader goes through `handleEmptyBody`. When no reader matches and both the body and `Content-Type` are absent, MVC returns null directly, without empty-body advice, and the required-value check decides the outcome. For this POST, a nonempty body with no eligible reader instead produces `HttpMediaTypeNotSupportedException`.
4. MVC checks whether the resulting value is required after conversion or empty-body advice. If a required value is still null, it raises `HttpMessageNotReadableException`.
5. Binder validation applies to the materialized value, including any replacement supplied by advice, before controller invocation.

A custom converter for `text/csv` shows the extension point in full:

```java
package com.example.binding;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import org.springframework.http.HttpInputMessage;
import org.springframework.http.HttpOutputMessage;
import org.springframework.http.MediaType;
import org.springframework.http.converter.AbstractHttpMessageConverter;

public class CsvOrderHttpMessageConverter extends AbstractHttpMessageConverter<OrderResponse> {

    public CsvOrderHttpMessageConverter() {
        super(StandardCharsets.UTF_8, new MediaType("text", "csv"));
    }

    @Override
    protected boolean supports(Class<?> type) {
        return type == OrderResponse.class;
    }

    @Override
    public boolean canRead(Class<?> type, MediaType mediaType) {
        return false;
    }

    @Override
    protected OrderResponse readInternal(
            Class<? extends OrderResponse> type, HttpInputMessage inputMessage) {
        throw new UnsupportedOperationException("write-only converter");
    }

    @Override
    protected void writeInternal(OrderResponse order, HttpOutputMessage outputMessage) throws IOException {
        String line = quote(order.orderId()) + "," + quote(order.customerId())
                + "," + order.quantity() + "\r\n";
        outputMessage.getBody().write(line.getBytes(StandardCharsets.UTF_8));
    }

    private static String quote(String value) {
        String escaped = value == null ? "" : value.replace("\"", "\"\"");
        return "\"" + escaped + "\"";
    }
}
```

A class-based converter suffices for one record type. The base class still requires a `readInternal` implementation, but `canRead` keeps that method out of normal MVC dispatch. A converter for a parameterized type such as `List<OrderResponse>` can use a generic or type-aware converter API to inspect the declared element type.

### See It Yourself

Turn on the framework's own trace logging:

```yaml
logging:
  level:
    org.springframework.web: TRACE
```

With a valid request, look for a `Read "application/json" to [...]` message and a `Writing [...]` message. These show the media type or body value, not necessarily the converter's class. Inspect the selected converter in the debugger if you need to identify it. Then send a body with the wrong header:

```bash
curl -i -H 'Content-Type: text/plain' \
  --data '{"customerId":"c-1","quantity":2}' \
  http://localhost:8080/orders
```

The response status is 415. No request-body converter was consulted because the mapping itself refused the request. Use `-H 'Content-Type:'` to suppress curl's default header for `--data`. For this nonempty body, the JSON-only `consumes` condition still rejects the request: the missing type is treated as `application/octet-stream`, not inferred from the bytes. A debugger breakpoint on `AbstractMessageConverterMethodArgumentResolver.readWithMessageConverters` shows the converter list, in order, at the exact moment the choice is made.

**Key points**

- MVC configures its resolver, return-handler and converter lists at startup; selection, advice, conversion and validation happen per request.
- The `@RequestBody` processor delegates decoding to `readWithMessageConverters`; other request-processing paths can also consume a body.
- Unreadable JSON normally gives 400; an unsupported request media type gives 415; incompatible response negotiation gives 406. An advertised representation with no writer normally gives 500.

## Production Concerns and Pitfalls

The default failure handling is already reasonable, but its response bodies are generic. Map them explicitly:

```java
package com.example.binding;

import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

@RestControllerAdvice
public class BindingErrorHandler {

    @ExceptionHandler(HttpMessageNotReadableException.class)
    public ProblemDetail onUnreadable() {
        ProblemDetail problem = ProblemDetail.forStatus(HttpStatus.BAD_REQUEST);
        problem.setTitle("Unreadable request body");
        problem.setDetail("Send a JSON body that matches the order request schema.");
        return problem;
    }
}
```

With Jackson JSON, `ProblemDetail` prefers `application/problem+json`; the actual representation depends on negotiation and available writers. Enable `spring.mvc.problemdetails.enabled=true` to let Boot configure problem-detail advice for standard MVC exceptions that are not handled by a higher-priority handler.

```mermaid
flowchart TD
    A["Jackson input parse failure"] --> B["HttpMessageNotReadableException"]
    B --> C{"Applicable exception handler selected?"}
    C -- "application problem-detail handler" --> D["application ProblemDetail: 400"]
    C -- "Boot problem-detail advice" --> H["Boot ProblemDetail: 400"]
    C -- "none, default fallback" --> E["DefaultHandlerExceptionResolver: sendError(400)"]
    E --> I["servlet error dispatch can supply a body"]
    F["no reader for a nonempty POST body"] --> G["HttpMediaTypeNotSupportedException: normally 415"]
```

1. The JSON converter wraps a parsing failure in `HttpMessageNotReadableException`, retaining the cause.
2. `ExceptionHandlerExceptionResolver` looks for an applicable controller-local handler before consulting ordered advice. An application advice handler wins only if no applicable handler takes precedence.
3. With no applicable handler, the default resolver sends a 400 servlet error. It does not write its own body, but a container error page or Boot's `/error` can supply one.
4. For a nonempty POST body that no converter supports, the usual result is `HttpMediaTypeNotSupportedException` and 415, not a parsing error.

Three more pitfalls. First, strictness: Jackson by default ignores unknown properties, so a client typo silently becomes a default. For public APIs, fail loudly with `spring.jackson.deserialization.fail-on-unknown-properties=true`. Second, size: ordinary MVC JSON binding does not impose a general total-byte limit. Jackson parses incrementally and has parser constraints, but databinding still builds objects whose memory footprint can differ substantially from the wire size. Enforce an explicit byte limit at the proxy or with a counting servlet request wrapper that also handles requests without `Content-Length`. Third, ordering: a converter added at the end of the list is dead code for media types that an earlier converter already claims.

Advice is the safe place for cross-cutting body work, not a converter. `ResponseBodyAdvice.beforeBodyWrite` receives the Java value after writer selection but before serialization; any replacement must work with the selected writer and media type. `RequestBodyAdvice.beforeBodyRead` can transform or inspect the input after reader selection but before decoding. Both advice types can restrict where they apply through `supports`.

**Key points**

- Handle `HttpMessageNotReadableException` yourself to control the 400 body.
- Unknown properties are ignored unless you change the Jackson feature.
- Request body size is not limited by MVC; enforce it outside the framework.

## What Request Binding and Message Converters Are NOT

### Not a Validator

Converters produce objects; they do not enforce constraints. Jackson will happily construct a `PlaceOrderRequest` with a null `customerId` and a negative `quantity`. For this DTO, MVC applies `@NotBlank` and `@Positive` during validation after conversion. `@Valid` is one trigger; `@Validated` can also trigger binder validation. Keep business rules out of the converter and map their failures explicitly if the API contract requires a status such as 422.

### Not a Mapping Layer to Your Entities

A converter knows nothing about JPA. If serialization traverses an uninitialized lazy association, it can trigger queries while the persistence context is open or fail with a lazy-initialization error when that association is detached. An association omitted from serialization or already initialized need not do either. DTOs are not ceremony; they are the contract the converter actually binds to, and they keep persistence concerns out of the wire format.

### Not a Security Boundary

Binding is structural, not authoritative. Mass assignment can happen when the target type exposes a property such as `role` or `price` for deserialization and client input can set it. Treat every bound object as untrusted input: whitelist fields in the record, reject unknown properties, and never let a bound object decide authorisation.

**Key points**

- Conversion is structural; validation and authorisation are separate passes.
- Bind to DTOs, never to entities with lazy state.
- Review which properties the deserializer actually exposes for input; keep privileged values out of the request DTO.

## Putting It All Together

```mermaid
flowchart TD
    A["POST /orders"] --> B["handler mapping checks consumes and produces"]
    B --> C["resolveArgument: select a reader for @RequestBody"]
    C --> D["RequestBodyAdvice beforeBodyRead"]
    D --> E["selected converter decodes body"]
    E --> F["afterBodyRead, required-value check, then @Valid"]
    F --> G["controller returns OrderResponse"]
    G --> S["ServletInvocableHandlerMethod sets 201"]
    S --> H["negotiate response media type and select writer"]
    H --> I["ResponseBodyAdvice beforeBodyWrite"]
    I --> W["selected converter writes JSON"]
    W --> J["201 with JSON body"]
```

1. Handler mapping checks both the request `Content-Type` against `consumes` and the acceptable response types against `produces`.
2. The resolver composite picks the body processor, which selects a converter for the target type and media type.
3. For a nonempty body, `beforeBodyRead` can transform the input passed to that converter.
4. The converter reads the body; `afterBodyRead` can replace the result before the required-value and validation checks.
5. With this signature, validation errors prevent invocation. On success, the controller receives the validated record and returns an `OrderResponse`.
6. `ServletInvocableHandlerMethod` sets 201 from `@ResponseStatus` before delegating return-value handling.
7. MVC negotiates the response media type, selects the first eligible writer and runs applicable `ResponseBodyAdvice` before that writer emits the JSON.

The checklist that keeps this predictable: put the contract in annotations, not in code (`consumes`, `produces`, `@Valid`); bind to records you control; add custom converters with the builder-based `configureMessageConverters` callback and verify writer order when converters overlap; map `HttpMessageNotReadableException` to a stable `ProblemDetail`; cap body size outside the framework. Doing those five things is what turned the manual-parse endpoint into one that answers 415, 400 and 201 for the right reasons.

**Key points**

- For this endpoint, match the request and response media conditions, resolve and validate the body, invoke the controller, then select the response representation and write it.
- Every extension point sits at a known position in that order.
- Contract in annotations, size limit at the edge, errors as problem details.
