# @WebMvcTest and MockMvcTester

Your team changes `POST /orders` so that an operator can submit an order with a SKU and a quantity. The controller still calls the right service method in its unit test. In the running application, though, a request with a blank SKU gets through, and a client that expects a structured error receives a different response.

You add a test that starts the whole application. It catches both regressions, but it also needs a database and runs startup code unrelated to ordering. The next developer who changes an error response has to wait for all of that just to learn whether a JSON field has the right name.

Instead, you start the part of Spring that receives HTTP requests and replace the order service with a test double. You send the same JSON a client would send. Spring applies the security rules, finds the controller method, reads and validates the body, and writes a response. The test checks both the response and whether the service was called.

The useful question is not “Did this Java method return the right object?” It is “Given this request and this caller, what response does Spring produce, and does the request reach the business operation?”

**`@WebMvcTest` loads a focused Spring MVC test context, and `MockMvcTester` sends simulated servlet requests through it and exposes the responses for AssertJ assertions without opening a network port.**

## Draw the Test Boundary

Spring MVC is the servlet-based web framework that maps requests to controller methods and turns their results into responses. A servlet request is the Java representation of an incoming HTTP request. A test *slice* is an application context, Spring’s container for configured objects called beans, that loads only a selected part of the application. In this slice, Spring MVC is real, but the `OrderService` collaborator is a Mockito mock: a test double with responses and interactions the test controls.

```mermaid
flowchart LR
    Request["Simulated request"] --> Security["Security filters"]
    Security -->|Allowed| MVC["Spring MVC"]
    Security -->|Denied| Response["Response"]
    MVC -->|Valid input| Service["Mock order service"]
    MVC -->|Invalid input| Response
    Service -->|Returns order| MVC
    MVC -->|Writes order| Response
```
1. **Simulated request** supplies the method, path, headers, body, and test identity. It enters **Security filters**, request-processing components that can act before the controller.
2. **Security filters** send an allowed request to **Spring MVC**. A denied request goes straight to **Response**, so a security failure can prevent body parsing and validation altogether.
3. **Spring MVC** sends valid input to **Mock order service** through the controller. On the invalid-input path shown here, Spring MVC writes an error to **Response** without calling the service.
4. **Mock order service** returns an order to the controller in **Spring MVC**. Spring MVC writes the order and its HTTP status to **Response**.

The boundary in this lesson is `POST /orders`. The client sends a JSON SKU and quantity. An authenticated caller must have the `ORDER_WRITE` authority, a permission represented by a string. A successful response is `201 Created`, with a `Location` header and a JSON order. A body that fails validation produces `400 Bad Request` and a problem document, a structured HTTP error representation.

Add the following dependencies to a Maven project that already uses Spring Boot dependency management. The Validation starter supplies the implementation that evaluates Jakarta Validation constraints. The Security test module supplies test users and request helpers for security checks.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-validation</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-security</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-webmvc-test</artifactId>
        <scope>test</scope>
    </dependency>
    <dependency>
        <groupId>org.springframework.security</groupId>
        <artifactId>spring-security-test</artifactId>
        <scope>test</scope>
    </dependency>
</dependencies>
```

Put the examples in `com.example.orders`. In an existing application, place that package beneath the main `@SpringBootApplication` class’s package so the test can find the application’s primary configuration. The service interface below is the boundary: the full application supplies an implementation, while the slice supplies a mock. There is no reason for this lesson’s tests to create a database just to return an order number.

**Key points**
- Keep request handling real and replace the business collaborator at the controller boundary.
- Assert the observable HTTP response, not just the controller’s Java return value.
- A denied request can finish before Spring MVC reads the body.

## Build and Test the Order Endpoint

Start with the controller. `@RequestBody` tells Spring MVC to read the request body into a Java value. `@Valid` tells it to evaluate the constraints on that value before invoking the controller. Constructor injection makes the controller’s dependency visible and lets the same controller work with a real service or a mock.

```java
package com.example.orders;

import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Positive;

import java.net.URI;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {

    private final OrderService orderService;

    public OrderController(OrderService orderService) {
        this.orderService = orderService;
    }

    @PostMapping("/orders")
    public ResponseEntity<OrderReceipt> create(
            @Valid @RequestBody CreateOrder request) {
        OrderReceipt receipt = orderService.place(request);
        return ResponseEntity.created(URI.create("/orders/" + receipt.id()))
                .body(receipt);
    }

    public record CreateOrder(@NotBlank String sku, @Positive int quantity) {}

    public record OrderReceipt(long id, String sku, int quantity) {}
}

interface OrderService {

    OrderController.OrderReceipt place(OrderController.CreateOrder request);
}
```

Controller advice is a bean that can apply exception handling across controllers. This advice translates a body that was readable as JSON but failed validation into a problem document. It sorts and deduplicates field names so the response does not depend on the order in which validation constraints are evaluated. A malformed JSON body is a different failure and does not use this handler.

```java
package com.example.orders;

import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.http.ResponseEntity;
import org.springframework.validation.FieldError;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

@RestControllerAdvice(assignableTypes = OrderController.class)
public class OrderErrors {

    @ExceptionHandler(MethodArgumentNotValidException.class)
    public ResponseEntity<ProblemDetail> invalidOrder(
            MethodArgumentNotValidException exception) {
        ProblemDetail problem = ProblemDetail.forStatusAndDetail(
                HttpStatus.BAD_REQUEST, "One or more order fields are invalid.");
        problem.setTitle("Invalid order");
        problem.setProperty("invalidFields", exception.getBindingResult()
                .getFieldErrors().stream()
                .map(FieldError::getField)
                .distinct()
                .sorted()
                .toList());
        return ResponseEntity.badRequest().body(problem);
    }
}
```

A `SecurityFilterChain` describes which security filters apply and how requests are authorized. This example keeps the policy in a dedicated configuration class that both the application and the slice can use. It enables HTTP Basic authentication in the application. The tests will supply a test identity without sending a password, so they can check authorization but do not verify the application’s credential handling.

```java
package com.example.orders;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class OrderWebSecurity {

    @Bean
    SecurityFilterChain orderSecurityFilterChain(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(requests -> requests
                        .requestMatchers(HttpMethod.POST, "/orders")
                        .hasAuthority("ORDER_WRITE")
                        .anyRequest().denyAll())
                .httpBasic(Customizer.withDefaults())
                .build();
    }
}
```

Cross-site request forgery, or CSRF, is an attack in which a site causes a browser to send an unwanted request with credentials the browser already has. The example leaves Spring Security’s CSRF protection enabled. To test a protected `POST` without getting stopped at that check, attach a valid test token. To test a request without a token, omit it deliberately.

```mermaid
flowchart TD
    Start["POST /orders"] --> Token["Valid CSRF token?"]
    Token -->|No| Forbidden["403 Forbidden"]
    Token -->|Yes| Permission["Has ORDER_WRITE?"]
    Permission -->|No - authenticated| Forbidden
    Permission -->|Yes| Body["Order body passes validation?"]
    Body -->|No| Invalid["400 problem document"]
    Body -->|Yes| Created["201 order receipt"]
```
1. **POST /orders** enters the security chain. **Valid CSRF token?** checks whether this request meets the CSRF requirement; without a valid token, the request takes the **403 Forbidden** path in this example.
2. With a valid token, **Has ORDER_WRITE?** checks the identity’s authority. For the authenticated callers shown here, a caller without that authority also receives **403 Forbidden**, but for a different reason.
3. A caller with `ORDER_WRITE` reaches **Order body passes validation?** Spring MVC reads the body and evaluates its field constraints. The failing branch shown here assumes readable JSON and produces a **400 problem document**.
4. Valid input reaches the order service. On success, the controller returns **201 order receipt**, with the URI in `Location` and the receipt in the body.

`@WebMvcTest(OrderController.class)` selects the controller under test; it does not mean that the controller is the only bean. Discovered MVC components such as `OrderErrors` can still participate. Import `OrderWebSecurity` explicitly because the policy lives in an ordinary configuration class. `@MockitoBean` supplies the missing service in the slice. With the MVC test starter on the classpath, the slice also configures `MockMvcTester`.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.BDDMockito.given;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.springframework.security.test.web.servlet.request
        .SecurityMockMvcRequestPostProcessors.csrf;

@WebMvcTest(OrderController.class)
@Import(OrderWebSecurity.class)
@WithMockUser(authorities = "ORDER_WRITE")
class OrderControllerWebTest {

    private final MockMvcTester mvc;

    @MockitoBean
    private OrderService orderService;

    @Autowired
    OrderControllerWebTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void returnsTheCreatedOrderAndItsLocation() {
        var request = new OrderController.CreateOrder("BOOK-42", 2);
        given(orderService.place(request))
                .willReturn(new OrderController.OrderReceipt(731, "BOOK-42", 2));

        var result = mvc.post().uri("/orders")
                .with(csrf())
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                        {"sku":"BOOK-42","quantity":2}
                        """)
                .exchange();

        assertThat(result).hasStatus(201)
                .hasHeader("Location", "/orders/731");
        assertThat(result).bodyJson().extractingPath("$.id").isEqualTo(731);
        assertThat(result).bodyJson().extractingPath("$.sku").isEqualTo("BOOK-42");
        assertThat(result).bodyJson().extractingPath("$.quantity").isEqualTo(2);
        verify(orderService).place(request);
    }

    @Test
    void rejectsBlankSkuWithoutPlacingAnOrder() {
        var result = mvc.post().uri("/orders")
                .with(csrf())
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                        {"sku":" ","quantity":2}
                        """)
                .exchange();

        assertThat(result).hasStatus(400);
        assertThat(result).bodyJson().extractingPath("$.status").isEqualTo(400);
        assertThat(result).bodyJson().extractingPath("$.title")
                .isEqualTo("Invalid order");
        assertThat(result).bodyJson().extractingPath("$.invalidFields[0]")
                .isEqualTo("sku");
        verifyNoInteractions(orderService);
    }

    @Test
    void rejectsWriteWithoutCsrfToken() {
        assertThat(mvc.post().uri("/orders")
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                        {"sku":"BOOK-42","quantity":2}
                        """)
                .exchange()).hasStatus(403);

        verifyNoInteractions(orderService);
    }

    @Test
    @WithMockUser(authorities = "ORDER_READ")
    void rejectsReadOnlyCallerEvenWithValidCsrfToken() {
        assertThat(mvc.post().uri("/orders")
                .with(csrf())
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                        {"sku":"BOOK-42","quantity":2}
                        """)
                .exchange()).hasStatus(403);

        verifyNoInteractions(orderService);
    }
}
```

`exchange()` executes the request and returns a result you can reuse. That matters on a write endpoint: make one request, then assert the status, header, and body on that same exchange. The literal JSON is deliberate. If you built it by serializing `CreateOrder` with the application’s mapper, a change to a JSON field name could change both your fixture and the application together. The test should represent the client’s current contract, not derive the contract from the code it checks.

**Key points**
- Import the actual web security configuration rather than substituting an easier policy.
- Keep the identity, CSRF token, and request body explicit when they decide the outcome.
- Reuse one result for multiple assertions and keep public JSON fixtures independent of DTO serialization.

## Under the Hood

### Before the First Request

The Spring TestContext Framework is the part of Spring Test that manages test application contexts and integrates them with JUnit. `@WebMvcTest` selects Boot’s `WebMvcTestContextBootstrapper` and disables general auto-configuration, the process that otherwise selects framework configuration according to what is available. The slice then imports the auto-configuration it needs for MVC testing. `WebMvcTypeExcludeFilter` narrows component scanning to MVC-relevant types. The type filter operates on scanning; it does not undo an explicit `@Import`.

Spring Test processes `@MockitoBean` as a bean override. In this example, it registers a mock for `OrderService` because the slice has no real service bean. By the time the container constructs `OrderController`, it can resolve the constructor argument to that mock. If you request a service of an ambiguous type, make the target explicit rather than letting a test depend on incidental bean selection.

During context initialization, `RequestMappingHandlerMapping` discovers controller methods and builds a registry of mappings. A mapping describes conditions such as path and HTTP method and points to a `HandlerMethod`, a representation of the controller bean and Java method. The registry is built once for the context, not rebuilt for every call. `RequestMappingHandlerAdapter` prepares the components that know how to supply method arguments and process return values. Boot’s test configuration builds `MockMvc` for the web application context and supplies `MockMvcTester` as its AssertJ-facing API.

Spring Test can reuse the initialized context across tests with the same effective configuration. The mapping registry and singleton beans belong to that shared context. The simulated servlet request, response, and their attributes belong to one exchange. Normally the mock is reset after each test method, so shared context does not mean shared stubbing.

### One Exchange, Step by Step

A message converter reads or writes a body in a particular representation, such as JSON. An argument resolver supplies the value for a controller parameter. A return-value handler takes the result of a controller method and decides how to apply it to the response. Those three jobs are distinct, which is why validation can fail after JSON parsing but before a controller runs.

```mermaid
sequenceDiagram
    participant T as Test
    participant M as MockMvc
    participant F as Filters
    participant D as Dispatcher
    participant A as MVC adapter
    T->>M: Execute exchange
    M->>F: Pass request and response
    alt Request denied
        F-->>M: Write denial
    else Request allowed
        F->>D: Continue filter chain
        D->>D: Find matching handler
        D->>A: Handle mapped method
        A->>A: Read and validate body
        alt Valid body
            A->>A: Invoke and write response
            A-->>D: Complete handling
        else Invalid fields
            A-->>D: Raise validation exception
            D->>D: Resolve and write problem
        end
        D-->>F: Return from servlet
        F-->>M: Return from filters
    end
    M-->>T: Return exchange result
```
1. **Test** calls `exchange()` on the request built with `MockMvcTester`. The tester executes it through **MockMvc**, whose `perform` operation obtains the `MockHttpServletRequest` from the request builder, sets up the mock response, and runs the configured mock filter chain.
2. **MockMvc** passes both objects to **Filters**. Spring Security’s `FilterChainProxy` selects the first matching security chain. `CsrfFilter` can deny a missing token; `AuthorizationFilter` checks the configured access rule when processing reaches it. On the denial branch, **Filters** write the failure response and return to **MockMvc** without invoking Spring MVC.
3. On the allowed branch, **Filters** continue to **Dispatcher**, Spring MVC’s `DispatcherServlet`. The servlet asks its handler mappings for a match. `RequestMappingHandlerMapping` uses the registry to identify the method for `POST /orders`.
4. **Dispatcher** calls **MVC adapter**, the `RequestMappingHandlerAdapter`, with that handler. The adapter uses `RequestResponseBodyMethodProcessor` to resolve the `@RequestBody` argument. A JSON message converter reads the body into `CreateOrder`, then validation checks the resulting record because the parameter is annotated with `@Valid`.
5. On the valid branch, **MVC adapter** invokes `OrderController.create`. The controller calls the mocked `OrderService` and returns a `ResponseEntity`. `HttpEntityMethodProcessor` applies its status and headers and uses a message converter to write the receipt body. **MVC adapter** then returns to **Dispatcher**.
6. On the invalid-fields branch, `RequestResponseBodyMethodProcessor` throws `MethodArgumentNotValidException` during argument resolution. The adapter propagates it without invoking the controller. **Dispatcher** consults its exception resolvers. `ExceptionHandlerExceptionResolver` finds `OrderErrors.invalidOrder` and invokes it; Spring MVC writes the returned `ProblemDetail` as the response body.
7. **Dispatcher** returns to **Filters**, which unwind back to **MockMvc**. **MockMvc** captures the completed exchange, and **Test** receives the result through `MockMvcTester`. The AssertJ assertions inspect that captured status, headers, and body.

For this synchronous endpoint, the exchange runs on the calling test thread. There is no listening socket, server connector, or server request thread. The servlet and filters operate on Java objects, not on bytes arriving over a network. This is why the test can exercise the actual MVC and security decisions without also exercising the server’s HTTP parser or thread pool.

Keep the failure points separate when debugging. A CSRF denial happens in a filter. Invalid fields fail during MVC argument resolution. An exception thrown by the service would happen after the controller starts. A response serialization error would happen later still, after the controller has already called the service. The status alone does not prove how far the request got; a targeted interaction assertion can.

### See It Yourself

Put this configuration in `src/test/resources/application.yml` while investigating:

```yaml
logging:
  level:
    org.springframework.web.servlet.DispatcherServlet: DEBUG
    org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping: TRACE
    org.springframework.security.web.FilterChainProxy: DEBUG
```

Run the validation test and the missing-token test separately:

```bash
./mvnw -Dtest=OrderControllerWebTest#rejectsBlankSkuWithoutPlacingAnOrder test
./mvnw -Dtest=OrderControllerWebTest#rejectsWriteWithoutCsrfToken test
```

Set breakpoints in `DispatcherServlet.doDispatch`, `RequestResponseBodyMethodProcessor.resolveArgument`, and `OrderErrors.invalidOrder`. The blank-SKU request reaches all three; the missing-token request does not reach the dispatcher. For that request, set a breakpoint in `CsrfFilter.doFilterInternal` instead. Remove the temporary trace logging once you have narrowed down the failure.

**Key points**
- The context, handler mappings, and MVC components are built before the first request.
- The security filters can return a response before `DispatcherServlet` runs.
- Parsing, field validation, controller invocation, and response writing are distinct failure points.

## Keep the Slice Honest

The easiest way to make a misconfigured test pass is to remove the thing it is supposed to check. For security tests, that often means disabling filters after the first unexpected `403`. The annotation configuration below is syntactically valid, but it is the wrong setup for anyone claiming to test whether the order endpoint denies unauthorized writes.

```java
package com.example.orders;

import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

@WebMvcTest(OrderController.class)
@Import(OrderWebSecurity.class)
@AutoConfigureMockMvc(addFilters = false) // Wrong for a security contract: skips filters.
class OrderControllerWithoutFilters {

    @MockitoBean
    private OrderService orderService;
}
```

The right setup is `OrderControllerWebTest`: leave filters enabled, use a valid token for the authority test, and omit the token only in the CSRF test. `@WithMockUser(authorities = "ORDER_WRITE")` supplies that exact permission. Using `roles = "ORDER_WRITE"` would instead create an authority named `ROLE_ORDER_WRITE`, which does not match `hasAuthority("ORDER_WRITE")`.

```mermaid
flowchart TD
    Failure["Unexpected 403"] --> Filters["Filters enabled?"]
    Filters -->|No| Enable["Restore filters"]
    Filters -->|Yes| Csrf["Valid test CSRF token?"]
    Csrf -->|No| Token["Supply token for authority test"]
    Csrf -->|Yes| Authority["Inspect authority and policy"]
```
1. **Unexpected 403** starts the diagnosis. Check **Filters enabled?** first so you know whether you are testing the real chain.
2. If filters are disabled, **Restore filters** before drawing conclusions about authorization. If filters are enabled, move to **Valid test CSRF token?** because a missing token can finish the request before the authority check.
3. If the token is missing, **Supply token for authority test** so that test can reach authorization. Keep the token absent in the separate CSRF rejection test.
4. If the token is valid, **Inspect authority and policy**. Compare the identity’s exact authority strings with the imported policy, and check which security chain matches the path.

Be just as careful with malformed input. To test invalid fields, send readable JSON with a blank SKU, not broken JSON syntax. Both requests can yield `400`, but one tests the validation advice and the other tests a body-reading failure. Checking `invalidFields` and verifying no service interaction distinguishes the intended outcome from a coincidental status match.

A slice can also become expensive by accident. Each distinct set of configuration classes, bean overrides, or test property values can change the context cache key. If every test class has a bespoke setup, the suite can repeatedly initialize MVC and security even though each test only makes one request. Group cases for the same controller and configuration. Avoid discarding a context just to clear Mockito stubs; the normal mock reset already handles that.

Finally, do not infer throughput from this suite. In production, a slow order service can hold server request threads, requests can queue under load, and clients can time out before receiving JSON. The mock returns immediately, and the test thread does not compete for a server connection. Use this slice to prove how the web boundary behaves, not to estimate how much traffic it can carry.

**Key points**
- Fix an unexpected `403` by isolating the rejecting check, not by disabling filters.
- Assert enough of the error response to distinguish the failure you meant to test.
- Reuse slice configurations where it makes sense; do not trade a focused test for an artificial one.

## What a Web MVC Slice Is NOT

```mermaid
flowchart TD
    Question["What could break?"]
    Question -->|Business rule| Unit["Unit test"]
    Question -->|HTTP behavior in MVC| Slice["Web MVC slice"]
    Question -->|Full application wiring| Integration["Full-context test"]
    Question -->|Network or server behavior| Server["Live-server test"]
```
1. **What could break?** identifies the layer where the regression would occur. Choose a test that actually runs that layer.
2. For a **Business rule**, choose **Unit test** and exercise the relevant Java logic directly.
3. For **HTTP behavior in MVC**, choose **Web MVC slice** and exercise filtering, routing, conversion, validation, and response writing through simulated requests.
4. For **Full application wiring**, choose **Full-context test** and see whether the application’s actual collaborators and configuration work together.
5. For **Network or server behavior**, choose **Live-server test** and send traffic to a listening server. Starting more beans without sending network traffic would not test that boundary.

### Not a Unit Test

A unit test of `OrderController.create` can verify how a receipt becomes a `Location` URI. It cannot show that `POST /orders` maps to that method, that `@Valid` rejects the input before invocation, or that `OrderErrors` turns a validation exception into a problem document. A direct method call is the wrong entry point for those questions.

### Not a Full Application Integration Test

A green slice does not show that the real `OrderService` bean exists, writes to a database, or rolls back when storage fails. Nor does an explicit security import prove that the full application discovers that configuration or selects the same chain in the presence of other chains.

When the question is full application wiring but not the network, use a full application context with mock servlet requests. `@AutoConfigureMockMvc` adds that request support to the following test; it does not replace the application’s real collaborators. This skeleton assumes the full application has an `OrderService` implementation and its normal test infrastructure.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest
@AutoConfigureMockMvc
class OrderApplicationWiringTest {

    @Test
    void startsTheRealApplicationAndConfiguresMockRequests(
            @Autowired MockMvcTester mvc) {
        assertThat(mvc).isNotNull();
    }
}
```

This example checks startup only. Add a request and an assertion against the real outcome when you need to prove a path across the web and service layers. A full context by itself does not turn a startup assertion into an end-to-end check.

### Not a Network Test

A simulated request bypasses the reverse proxy, connector, and TLS handshake. It cannot show whether any of those layers mishandles the request, although a full-context test that starts a real server can still catch connector or TLS startup failures. TLS is the protocol that protects network traffic; a mock request never negotiates it. Start a real server and use a real HTTP client for server behavior. Include the actual proxy or TLS termination layer when it is part of the question.

**Key points**
- Use direct Java calls for business rules that do not depend on the web framework.
- Use a full context for wiring questions, without assuming it tests the network.
- Use a listening server when the suspected failure occurs on the wire.

## Putting It All Together

The order tests answer four different questions. Can an authorized caller create an order? Are readable but invalid fields rejected before the service runs? Can a caller omit a required CSRF token? Can an authenticated caller with only read permission place an order? Each test changes one condition and keeps the others valid.

```mermaid
flowchart TD
    Contract["Order HTTP contract"]
    Contract --> Success["Valid writer gets 201"]
    Contract --> Invalid["Invalid SKU gets 400"]
    Contract --> Token["Missing token gets 403"]
    Contract --> Permission["Read-only caller gets 403"]
    Success --> Call["One order service call"]
    Invalid --> NoCall["No order service call"]
    Token --> NoCall
    Permission --> NoCall
```
1. **Order HTTP contract** identifies the public behavior to preserve, including what must happen and what must not happen.
2. **Valid writer gets 201** requires the success status, `Location`, and JSON receipt. **One order service call** verifies that the controller passed the expected request to the business boundary exactly once.
3. **Invalid SKU gets 400** requires the validation problem document, not merely a client-error status. **No order service call** confirms that invalid input was stopped before business processing.
4. **Missing token gets 403** proves CSRF rejection even for a writer. It leads to **No order service call** because the request never reaches the controller.
5. **Read-only caller gets 403** supplies a valid token so the permission check can run. It also leads to **No order service call**, this time because the authenticated caller lacks the required authority.

You can run the focused class with `./mvnw -Dtest=OrderControllerWebTest test`. If it fails, locate the first unexpected decision. Start with the status, then inspect the headers or problem body, and finally check whether the service was called. That order gives you a useful distinction: a request blocked by a filter, a request rejected by MVC, and a request accepted by the controller but written incorrectly are different bugs.

When adding the next test, ask which behavior a client would notice and which application components must run to prove it. Keep those components real. Replace the dependencies below that boundary, not the checks at the boundary itself.

**Key points**
- Make each negative case fail for one deliberate reason.
- Check both the client-visible response and any service call that must or must not happen.
- Add broader tests for risks the slice cannot observe rather than widening every MVC test.
