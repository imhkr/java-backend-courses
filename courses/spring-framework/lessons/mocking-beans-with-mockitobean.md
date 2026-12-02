# Mocking Beans with @MockitoBean

A customer reports that checkout returned a confirmation even though the payment provider declined the charge. You can reproduce the decline by constructing `CheckoutService` in a unit test, but that test never sends a request through the application. It cannot tell you whether the HTTP endpoint turns the decline into the right response.

You try a test that starts the application and sends a request through Spring MVC. Now the request reaches the real payment client. The test needs credentials and a network connection, and a mistake in its configuration could send a real charge.

The part you want to keep is Spring's wiring: the controller should call the real checkout service, and the service should receive its dependency the same way it does in production. The part you want to replace is the payment gateway, the interface through which the service requests a charge.

Spring manages those application objects as *beans* in an *application context*, a container that creates objects and connects them to their dependencies. Mockito can supply a *mock*, a substitute whose responses you configure and whose calls you can verify. Replace just the gateway bean and you can drive both approval and decline through the same HTTP path without calling the provider.

**`@MockitoBean` is a Spring test annotation that installs a Mockito mock in an application context so Spring-managed code receives it as a dependency.**

## Choose What to Replace

Start with the behavior you need to prove. For checkout, the contract is that `POST /checkout` returns `201 Created` when payment is approved and `409 Conflict` when it is declined. You also want to know that the gateway receives the amount from the HTTP request. Replacing the checkout service would still let you test how the controller maps a result to a status, but it would no longer test whether the real service passes the right amount to the gateway.

```mermaid
flowchart LR
    R["Checkout request"] --> C["Checkout controller"]
    C --> S["Real checkout service"]
    S --> M["Mock payment gateway"]
```
1. **Checkout request** enters Spring MVC and reaches **Checkout controller** through the application's request mapping.
2. **Checkout controller** passes the amount to **Real checkout service**. Neither object is a mock, so the test exercises their actual collaboration.
3. **Real checkout service** calls **Mock payment gateway** through the same interface it uses in production. The mock supplies the payment decision without reaching the network.

A Mockito *stub* is a rule you give a mock: for a particular call, return this value or throw this exception. A Mockito *verification* checks that a call happened. They answer different questions. A stub arranges the provider's decision; a verification checks what amount the application asked it to charge.

There is also a distinction between replacing a bean and creating a mock locally. Mockito's `@Mock` puts a mock in a test field when the Mockito JUnit extension initializes that test. It does not register the mock with Spring. Use `@Mock` when you construct the service yourself. Use `@MockitoBean` when Spring constructs the object under test and must supply the substitute.

One decision affects how strictly the test checks configuration. By default, `@MockitoBean` replaces a matching bean if one exists and creates a mock bean if none exists. The create behavior is useful in a *test slice*, which deliberately loads only a portion of the application. For example, an MVC slice might need a mock for a service that the slice does not load. In a full application test where the gateway is supposed to be present, prefer `enforceOverride = true`: if the target is missing, context initialization fails instead of quietly adding it.

**Key points**
- Keep real the code whose behavior you want the test to prove.
- `@Mock` changes a test field; `@MockitoBean` changes the dependencies Spring supplies.
- Use `enforceOverride = true` when an existing bean is part of the contract.

## Test the Checkout Path

Put the application types in separate files under `src/main/java/com/example/checkout` and the tests under `src/test/java/com/example/checkout`. Use `spring-boot-starter-webmvc` for the application and `spring-boot-starter-webmvc-test` for the tests. Let Spring Boot 4.2.0 manage the versions of its test dependencies.

The example has one payment gateway bean, `cardGateway`. Its implementation stands in for a production adapter and throws if called so the exercise cannot accidentally charge anyone. In a real application, the adapter would translate between the gateway interface and the provider's protocol.

```java
package com.example.checkout;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class CheckoutApplication {

    public static void main(String[] args) {
        SpringApplication.run(CheckoutApplication.class, args);
    }

    @Bean
    PaymentGateway cardGateway() {
        return amountInCents -> {
            throw new UnsupportedOperationException("No payment provider configured");
        };
    }
}
```

```java
package com.example.checkout;

public interface PaymentGateway {

    Decision charge(long amountInCents);

    enum Decision {
        APPROVED,
        DECLINED
    }
}
```

`CheckoutService` receives the gateway through its constructor. There is no test condition or test-specific constructor. Switching the bean changes which object implements `charge`, not which path the service takes to call it.

```java
package com.example.checkout;

import org.springframework.stereotype.Service;

@Service
public class CheckoutService {

    private final PaymentGateway paymentGateway;

    public CheckoutService(PaymentGateway paymentGateway) {
        this.paymentGateway = paymentGateway;
    }

    public PaymentGateway.Decision checkout(long amountInCents) {
        return paymentGateway.charge(amountInCents);
    }
}
```

```java
package com.example.checkout;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class CheckoutController {

    private final CheckoutService checkoutService;

    public CheckoutController(CheckoutService checkoutService) {
        this.checkoutService = checkoutService;
    }

    @PostMapping("/checkout")
    public ResponseEntity<Void> checkout(@RequestBody CheckoutRequest request) {
        return switch (checkoutService.checkout(request.amountInCents())) {
            case APPROVED -> ResponseEntity.status(HttpStatus.CREATED).build();
            case DECLINED -> ResponseEntity.status(HttpStatus.CONFLICT).build();
        };
    }

    public record CheckoutRequest(long amountInCents) {
    }
}
```

`@SpringBootTest` loads the application configuration. Its default web environment is a mock servlet environment: it does not open a server port. `@AutoConfigureMockMvc` configures the test infrastructure for dispatching requests to Spring MVC, and `MockMvcTester` provides assertions on the result. This combination exercises request mapping, JSON binding, application bean wiring, and response status without a socket.

```mermaid
sequenceDiagram
    participant T as Test
    participant M as MVC
    participant A as App
    participant G as Gateway mock
    T->>G: Stub 1599 as declined
    T->>M: POST checkout JSON
    M->>A: Dispatch with amount 1599
    A->>G: Charge 1599
    G-->>A: DECLINED
    A-->>M: 409 Conflict
    M-->>T: MVC result
    T->>G: Verify charge 1599
```
1. **Test** configures **Gateway mock** to decline a charge of `1599` cents.
2. **Test** submits the checkout JSON to **MVC** without opening a network connection.
3. **MVC** binds the JSON amount to a request object and dispatches to **App**, the real controller and service.
4. **App** calls **Gateway mock** with `1599`, using the gateway Spring injected into the service.
5. **Gateway mock** returns `DECLINED` because the argument matches the stub.
6. **App** maps that decision to `409 Conflict` and returns the response to **MVC**.
7. **MVC** gives **Test** the result, which the test checks for the expected HTTP status.
8. **Test** verifies that **Gateway mock** received one charge call with the specific amount.

Name the override `cardGateway` and require that it already exists. The explicit name makes the target clear if the application later gains another payment adapter. The test also asserts the response and verifies the amount separately: the status alone does not prove what the application sent to the gateway.

```java
package com.example.checkout;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.MediaType;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@SpringBootTest
@AutoConfigureMockMvc
class CheckoutHttpTest {

    @Autowired
    private MockMvcTester mvc;

    @MockitoBean(name = "cardGateway", enforceOverride = true)
    private PaymentGateway gateway;

    @Test
    void returnsConflictWhenPaymentIsDeclined() {
        when(gateway.charge(1599L)).thenReturn(PaymentGateway.Decision.DECLINED);

        var response = mvc.post().uri("/checkout")
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                        {"amountInCents":1599}
                        """)
                .exchange();

        assertThat(response).hasStatus(409);
        verify(gateway).charge(1599L);
    }

    @Test
    void returnsCreatedWhenPaymentIsApproved() {
        when(gateway.charge(2599L)).thenReturn(PaymentGateway.Decision.APPROVED);

        var response = mvc.post().uri("/checkout")
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                        {"amountInCents":2599}
                        """)
                .exchange();

        assertThat(response).hasStatus(201);
        verify(gateway).charge(2599L);
    }
}
```

Field injection here is for the test fixture. The application still uses constructor injection. In particular, the `@MockitoBean` field gives the test a reference to the installed override so it can stub and verify it; it does not inject anything directly into `CheckoutService`.

**Key points**
- A mock servlet environment exercises MVC without binding a port.
- An explicit bean name identifies the replacement when several beans share a type.
- Assert the observable result and verify interactions that represent meaningful requirements.

## Under the Hood

Two kinds of state are involved. Spring stores a *bean definition*, which describes how to obtain a bean, and a *singleton instance*, which is the shared object returned for that bean in one container. Mockito stores stubs and recorded calls on the mock. Spring decides which object goes into the checkout service; Mockito decides what happens when checkout calls that object.

The process starts before a test method. Spring's `TestContext` framework, which coordinates application contexts and test instances, builds a `MergedContextConfiguration` from the test configuration. That object represents the inputs to context loading and serves as a key for context reuse. It includes a set of *context customizers*, objects that can alter a context as it is prepared.

`BeanOverrideContextCustomizerFactory` discovers the bean override declarations. For `@MockitoBean`, `MockitoBeanOverrideProcessor` creates a `MockitoBeanOverrideHandler`. The handler describes the target, how to create the replacement, and whether creation is allowed if the target is missing. This metadata contributes to the customizer's identity. The cache can therefore distinguish tests that load the same application but install different overrides.

If the cache already contains a matching context, the framework reuses it and does not rebuild the singleton objects. On a cache miss, `BeanOverrideContextCustomizer` arranges for a `BeanOverrideBeanFactoryPostProcessor` to run during context refresh. A bean factory post-processor works with the bean factory before ordinary application singleton creation. That timing is why the checkout service receives the replacement in its constructor rather than keeping an old gateway reference.

```mermaid
sequenceDiagram
    participant T as TestContext framework
    participant O as Override support
    participant L as Context loader delegate
    participant C as Context cache
    participant F as Bean factory
    participant S as Checkout service
    T->>O: Discover override metadata
    T->>O: Prepare test instance
    O->>L: Obtain application context via TestContext
    L->>C: Look up context key
    alt Cache miss
        L->>O: Apply customizer through context loader before refresh
        O->>F: Install gateway mock during bean-factory post-processing
        F->>S: Construct with gateway mock
        L->>C: Cache refreshed context
    else Cache hit
        C-->>L: Return existing context
    end
    L-->>O: Return refreshed context
    O->>T: Set gateway field on test instance
```
1. The **TestContext framework** discovers the override metadata while building the merged configuration and before looking up the context.
2. During test-instance preparation, **Override support**, through `BeanOverrideTestExecutionListener`, requests the application context via `TestContext`.
3. The **Context loader delegate** checks the **Context cache** using a key that includes the override customizer.
4. On a miss, the context loader applies the customizer before refresh. During refresh, the override post-processor installs the mock in the **Bean factory** before ordinary singleton creation.
5. The **Bean factory** supplies the installed mock when it constructs **Checkout service**. The delegate then caches the refreshed context.
6. On a hit, the **Context cache** returns the existing context; the mock and service are not recreated.
7. The listener sets the test instance's gateway field to the installed override, so the test can stub the mock already held by the service.

For this test, `BeanOverrideBeanFactoryPostProcessor` finds `cardGateway` by name and checks it against the requested type. The handler creates a mock through Mockito, and the post-processor registers the replacement singleton under that bean name in the bean factory. For this ordinary `@Bean` method, the mock is already available when the factory resolves the dependency, so it does not need to invoke `cardGateway()` to create the original object.

Without a name, the override is selected by type. If you need to distinguish candidates, a field-level `@Qualifier` can identify the right one; in the absence of an explicit qualifier, the field name can serve as a fallback qualifier. That is a reason both to name ambiguous targets deliberately and to keep equivalent declarations consistent across test classes.

`BeanOverrideTestExecutionListener` handles the test-field injection as the test instance is prepared. The field is not a second mock. When the test calls `when(gateway.charge(1599L))`, Mockito records the stubbing on the same mock the application will call. The synchronous MVC request in this example runs on the calling test thread; there is no live servlet server dispatching it on a separate request thread. Mockito records the application's call and returns the matching decision on that request path.

The cached context outlives a test method, so the mock object can outlive it too. By default, `@MockitoBean` uses `MockReset.AFTER`. `MockitoResetTestExecutionListener` resets eligible mocks after the test method, clearing stubs and interaction history without rebuilding the context. The reset does not undo changes elsewhere, such as writes to a database or mutations of another singleton.

### See It Yourself

Turn on Spring's context cache logs in the test application's `application.yml`:

```yaml
logging:
  level:
    org.springframework.test.context.cache: DEBUG
```

Run the two checkout tests in the same test run. Watch the cache hit and miss statistics rather than expecting an exact count: other parts of the test infrastructure can look up the same context. To watch the replacement itself, put a breakpoint in `BeanOverrideBeanFactoryPostProcessor.postProcessBeanFactory` and another in the `CheckoutService` constructor. On the first context load, the post-processor runs before the constructor. The service constructor's gateway argument and the test field refer to the same object in this example. A breakpoint in `MockitoResetTestExecutionListener.afterTestMethod` lets you see when the stubs and interactions are cleared.

**Key points**
- Override metadata participates in the context cache key before the context is loaded.
- The bean factory installs the replacement before constructing ordinary application singletons.
- The test configures the installed mock, not a separate test-only instance.
- Reset clears Mockito state; it neither rebuilds the context nor resets application state.

## Avoid False Confidence and Slow Suites

A common false positive starts with a broad matcher. The test says “approve any amount” and checks only the response status. If a refactor changes cents to whole currency units before calling the gateway, the test still passes. A different mistake is relying on an unstubbed return value. With Mockito's default answers, an unstubbed `charge` returning this enum yields `null`; the controller's switch does not turn `null` into a legitimate payment decision.

```mermaid
flowchart TD
    Q["How is the mock used?"] --> A["Broad amount stub"]
    Q --> B["Exact amount stub"]
    Q --> C["Parallel tests share one mock"]
    A --> D["Wrong amount can still pass"]
    B --> E["Wrong amount fails the test"]
    C --> F["Stubs and resets can interfere"]
```
1. **How is the mock used?** is the question to ask before trusting a green test. Consider both what behavior the stub permits and who else can touch it.
2. With **Broad amount stub**, many input values produce the same approval. This leads to **Wrong amount can still pass** when the test only checks the status.
3. With **Exact amount stub**, the expected input is part of the setup. Along with the assertion and verification, this leads to **Wrong amount fails the test** because the call cannot silently satisfy the expected interaction.
4. When **Parallel tests share one mock**, they mutate the same stubbing and call history. This leads to **Stubs and resets can interfere** if one test changes or clears that state while another is using it.

The following passing test illustrates the weak assertion. It is useful as a counterexample, not as a test to add to the suite.

```java
package com.example.checkout;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.MediaType;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.when;

@SpringBootTest
@AutoConfigureMockMvc
class BroadStubCheckoutTest {

    @Autowired
    private MockMvcTester mvc;

    @MockitoBean(name = "cardGateway", enforceOverride = true)
    private PaymentGateway gateway;

    @Test
    void acceptsAnApprovedPayment() {
        when(gateway.charge(anyLong())).thenReturn(PaymentGateway.Decision.APPROVED); // Wrong: even a charge of zero is approved.

        var response = mvc.post().uri("/checkout")
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                        {"amountInCents":2599}
                        """)
                .exchange();

        assertThat(response).hasStatus(201);
    }
}
```

The corrected version is `CheckoutHttpTest`: stub `charge(2599L)` for the approval case and verify that same call. That verification states the required amount and, by default, checks for one matching invocation. It does not rule out a second call with a different amount. If the requirement is exactly one charge attempt of any amount, also check that the gateway had no other interactions. Avoid applying that restriction to every dependency by habit; it is valuable here because an extra charge is a business failure.

Avoid moving a response that varies by test into shared setup. A decline test should declare its own decline, not inherit an approval and then override it. Local stubs also make a failure easier to diagnose: the input, decision, and expected response are visible in one method.

The cost of adding one more annotated field is not always just the cost of making one more mock. Change the override metadata and you can create a new context cache key. On a miss, a full Boot test pays for bean creation and any infrastructure configured by that context. Across a suite, repeated context starts can dominate the actual assertions. Spring's default cache is bounded to 32 contexts; an evicted context has to be loaded again if a later test needs it. Separate test JVMs also have separate caches.

When several classes genuinely use the same override set, declare it consistently. Type-level `@MockitoBean` can be used as a meta-annotation, meaning an annotation on another annotation. This makes it possible to give a shared set a name without copying its configuration into each test.

```java
package com.example.checkout;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

import org.springframework.test.context.bean.override.mockito.MockitoBean;

@Target(ElementType.TYPE)
@Retention(RetentionPolicy.RUNTIME)
@MockitoBean(
        name = "cardGateway",
        types = PaymentGateway.class,
        enforceOverride = true)
public @interface WithMockCardGateway {
}
```

With the type-level form, retrieve the mock in the test through ordinary Spring injection, using `@Qualifier("cardGateway")` if needed. Use the shared annotation for tests that truly need the same substitution; a standard bundle of unrelated mocks makes it harder to tell what each test still exercises.

Context reuse is not test isolation. If you enable JUnit parallel execution, two tests can share a context and therefore share its mock. An after-method reset can run while another method is still arranging or asserting calls. Keep tests that mutate the same Spring mock from running concurrently, or isolate their contexts when parallelism justifies the startup cost. If application code calls the mock from a worker thread, wait for the work to finish before verifying it and returning from the test. Otherwise, the callback can arrive after verification or even after reset.

Finally, a gateway that always responds immediately says nothing about what happens when the provider slows down. Under load, outstanding requests can wait on the client connection pool or occupy request threads until timeouts expire. If the caller then retries a charge whose outcome was unknown, it can create a duplicate payment unless the provider and application agree on how to recognize the same attempt. Those are properties of the real integration. An MVC test with a mock at the gateway cannot establish them.

**Key points**
- Stub exact business inputs when accepting any value would hide a regression.
- Equivalent override declarations help context reuse; measure cache misses before optimizing.
- Tests sharing a cached mock must not race on stubbing, verification, or reset.
- A mock boundary is also the limit of what the test proves.

## What @MockitoBean Is NOT

```mermaid
flowchart TD
    Q["What must the test prove?"] --> U["Service behavior without Spring"]
    Q --> W["Spring wiring and HTTP behavior"]
    Q --> P["Payment adapter behavior"]
    U --> M["Plain Mockito test"]
    W --> B["Spring test with a mock bean"]
    P --> I["Real adapter integration test"]
```
1. **What must the test prove?** determines which dependencies to keep real and whether a Spring context is needed at all.
2. For **Service behavior without Spring**, use a **Plain Mockito test** and pass a mock to the service constructor yourself.
3. For **Spring wiring and HTTP behavior**, use a **Spring test with a mock bean** so the real controller and service run through Spring with a controlled gateway.
4. For **Payment adapter behavior**, use a **Real adapter integration test** that keeps the adapter and checks its interaction with a controlled HTTP endpoint or the provider's sandbox.

### Not a Requirement for Unit Tests

A unit test here means a test that constructs the service directly and runs it without Spring. If the only question is whether the service forwards a decline, starting Boot adds no evidence. Mockito's JUnit extension can create the mock, and the test can call the same constructor Spring uses.

```java
package com.example.checkout;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@ExtendWith(MockitoExtension.class)
class CheckoutServiceUnitTest {

    @Mock
    private PaymentGateway gateway;

    @Test
    void returnsTheGatewayDecision() {
        var service = new CheckoutService(gateway);
        when(gateway.charge(1599L)).thenReturn(PaymentGateway.Decision.DECLINED);

        assertThat(service.checkout(1599L)).isEqualTo(PaymentGateway.Decision.DECLINED);
        verify(gateway).charge(1599L);
    }
}
```

This test cannot find a missing gateway bean or a broken request mapping. That is not a shortcoming if the behavior under test is a service decision rather than Spring wiring. In the sample, the service is deliberately thin; if the MVC test is already the clearest place to protect the contract, there is no need to duplicate every assertion in a unit test.

### Not a Patch for Objects Created Outside Spring

If application code calls `new`, an override cannot swap out the object created by that expression. For example, a service that builds its own provider adapter inside `checkout` never asks the bean factory for that adapter. Adding `@MockitoBean` does not catch the constructor call, and adding a second mock does not fix the mismatch.

Use the constructor dependency shown in `CheckoutService` when the gateway is a collaborator the container should supply. If runtime selection is part of the design, inject the object responsible for that choice and test the selection explicitly. In either case, choose the replacement where the application actually gets the dependency.

### Not a Test of the Real Adapter

A gateway mock does not create an HTTP request to the provider. It cannot prove that you serialized the amount correctly, used the required authentication header, or mapped the provider's decline response to `DECLINED`. It also cannot prove that the provider honors a key that identifies retries of the same payment attempt.

Keep a separate test that uses the real adapter and a controlled endpoint to inspect sent requests and return representative responses. Use the provider's sandbox when the thing you need to verify is provider behavior, not just your client's interpretation of a response. The two tests fail for different reasons, which makes both more useful.

**Key points**
- A plain Mockito test is enough when Spring adds nothing to the claim.
- An override changes what the application context supplies, not what `new` constructs.
- Keep the real adapter in tests that make claims about its protocol or failure handling.

## Putting It All Together

For this checkout example, keep `CheckoutHttpTest` as the application-level check. It proves that Spring wires the service, binds an incoming amount, calls the payment interface with that amount, and maps both decisions to the intended HTTP statuses. It does not claim that the production provider is configured or reachable.

```mermaid
flowchart LR
    R["Define checkout contract"] --> B["Choose gateway boundary"]
    B --> I["Install named mock"]
    I --> T["Assert status and charge"]
    T --> A["Test real adapter separately"]
```
1. **Define checkout contract** means spelling out that approval yields `201`, decline yields `409`, and the amount in cents must reach the gateway unchanged.
2. **Choose gateway boundary** keeps the controller and service real while replacing the dependency that would otherwise contact the provider.
3. **Install named mock** tells Spring to replace `cardGateway` and fail if that bean is absent from the full application configuration.
4. **Assert status and charge** checks the client-facing result and the business-critical interaction using a stub local to each test.
5. **Test real adapter separately** covers protocol translation and provider failures that the checkout test intentionally excludes.

From the Maven project root, run just the HTTP test class while working on the contract:

```bash
mvn -Dtest=CheckoutHttpTest test
```

When a test fails, start with when it fails. If Spring cannot load the context, check the override name and whether the configuration actually defines that bean. If the request reaches the controller but the decision is `null`, check the amount and the mock's stubbing. If the result is correct but the charge verification fails, treat that as a mismatch in the behavior being promised, not a reason to widen the matcher.

The useful test is not the one that mocks the most objects. It is the one that lets a real defect cross enough of the application to become visible, while keeping the expensive or unsafe dependency out of the run.

**Key points**
- Pick the mock boundary by deciding what evidence the test must produce.
- Keep stubs local, target deliberate, and assertions tied to the checkout contract.
- Use separate tests for deterministic application behavior and real provider integration.
