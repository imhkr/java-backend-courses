# Testing Security

A customer can download invoice `42` from your billing application. Your controller test sends `GET /invoices/42`, sees `200 OK`, and passes. It proves that the request received `200 OK`, not that the response contained the requested invoice. It does not prove that a different customer will be refused.

The missing distinction is between authentication and authorization. Authentication establishes who is making the request. Authorization decides whether that identity may perform the requested action. Alice and Bob can both be authenticated customers without having the same rights to invoice `42`.

There is a second trap on the write path. Your application uses sessions, so a browser can attach its session cookie automatically. You enable protection against cross-site request forgery (CSRF), in which another site causes a browser to send a request the user did not intend. Now a cancellation test returns `403 Forbidden`. Did the app reject the user, or did it reject a missing CSRF token before it even checked the user's permissions?

After the change, you can answer both questions. You send a guest, an owner, a different customer, and an administrator through the actual security rules. You vary the inputs to the security policy, and each denied cancellation test also verifies that the mock did not receive `cancel(42L)`.

**A Spring MVC security test exercises the application's security rules at the HTTP boundary and checks both the response and whether the protected operation ran.**

## Turn the Policy Into Requests

An HTTP boundary is the point at which the application receives a request and produces a response. Test there because the caller sees a status, headers, and sometimes a body—not the Boolean returned by an authorization rule. Calling a controller method directly skips the code that decides whether the controller should run.

Start with a policy small enough to say aloud. A customer can read their own invoice. An administrator can read any invoice and is the only identity allowed to cancel one. A guest cannot read or cancel. Cancellation is a `POST`, and a valid CSRF token is required in addition to administrator access. The policy checks the right to use an endpoint before checking which invoice it exposes.

A role is a named category of permissions. Spring Security represents grants with `GrantedAuthority` objects attached to the authentication. The authorities in this example are identified by strings. Here, a customer receives `ROLE_CUSTOMER`, and an administrator receives `ROLE_ADMIN`. An *owner* is different: it is a relationship between a specific invoice and a specific identity, not a role.

```mermaid
flowchart TD
    Request["Invoice request"] --> Check["CSRF check"]
    Check -->|"POST with missing or invalid token"| Forbidden["403 Forbidden"]
    Check -->|"GET or POST with valid token"| Basic["HTTP Basic authentication if needed"]
    Basic -->|"Authentication fails"| Challenge["401 Unauthorized"]
    Basic -->|"No authentication failure"| Policy["Apply matching authorization rule"]
    Policy -->|"Granted"| MVC["Continue to Spring MVC"]
    Policy -->|"Denied"| Translate["ExceptionTranslationFilter"]
    Translate -->|"Anonymous caller"| Challenge
    Translate -->|"Authenticated caller"| Forbidden
```
1. **Invoice request** enters the security chain for the read and cancellation endpoints.
2. **CSRF check** rejects a `POST` with a missing or invalid token with **403 Forbidden**. A `GET` or a `POST` with a valid token continues.
3. **HTTP Basic authentication if needed** can return **401 Unauthorized** for failed credentials. A guest with no credentials and no existing identity continues to authorization as anonymous.
4. **Apply matching authorization rule** checks the route and, for customer reads, ownership. A grant lets Spring MVC attempt to invoke the handler.
5. On denial, **ExceptionTranslationFilter** starts authentication for an anonymous caller, producing **401 Unauthorized** in this Basic setup, or invokes the access-denied handler for an authenticated caller, producing **403 Forbidden**.

HTTP Basic is a mechanism in which a client sends credentials in the `Authorization` header and the server challenges unauthenticated clients with a `WWW-Authenticate` response header. We use it to make the guest response easy to observe. That `401` is a choice made by this security configuration, not a status that all Spring applications return for guests. A form-login application can redirect a guest to its login page instead.

Read the diagram in order when designing a negative case. A guest `POST` without a CSRF token tells you about CSRF, not about the guest challenge. A customer `POST` with a valid token and an administrator `POST` with the same token setup tell you whether the role changes the decision. Pair a denial with a nearby success; otherwise, a rule that denies everyone can pass all your negative tests.

**Key points**
- Authentication establishes identity; authorization checks what that identity can do.
- A role is attached to an identity; ownership is attached to a resource.
- A negative test proves a specific rule only if it gets past the rules that run first.

## Wire the Policy and Test It

Put the example in a Spring Boot Maven project whose parent or dependency management selects Boot `4.2.0`, with Java set to `25`. Use the MVC and security starters for the application, the MVC test starter for the test slice, and Spring Security's test library for request helpers.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-webmvc</artifactId>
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

A *test slice* loads the parts of a Spring application needed for one kind of test. `@WebMvcTest` loads MVC infrastructure and the selected controller without loading the regular service and database layers. `MockMvcTester` drives Spring MVC with mock servlet requests and gives you AssertJ assertions on the resulting response. You do not need a listening port to test the servlet filters, which are components that inspect a request before it reaches MVC.

The controller delegates to `InvoiceService`. The service also exposes the ownership lookup used by the policy. The interface lets the test supply a Mockito mock, a test double that returns configured values and records method calls, while leaving the security rules real.

```java
package com.example.billing;

public interface InvoiceService {
    boolean isOwnedBy(long invoiceId, String username);

    String read(long invoiceId);

    void cancel(long invoiceId);
}
```

```java
package com.example.billing;

import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/invoices")
public class InvoiceController {
    private final InvoiceService invoices;

    public InvoiceController(InvoiceService invoices) {
        this.invoices = invoices;
    }

    @GetMapping(path = "/{invoiceId}", produces = MediaType.TEXT_PLAIN_VALUE)
    public String read(@PathVariable("invoiceId") long invoiceId) {
        return invoices.read(invoiceId);
    }

    @PostMapping("/{invoiceId}/cancel")
    public ResponseEntity<Void> cancel(@PathVariable("invoiceId") long invoiceId) {
        invoices.cancel(invoiceId);
        return ResponseEntity.noContent().build();
    }
}
```

A `SecurityFilterChain` pairs a request matcher with the filters that apply to those requests. A *request matcher* is a predicate over an HTTP request. Inside the chain, separate matchers select authorization rules by method and path. The `{invoiceId}` segment captures a path variable for the read rule. An `AuthorizationManager` applies the selected rule to the request and the current identity.

```java
package com.example.billing;

import java.util.function.Supplier;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.authorization.AuthorizationDecision;
import org.springframework.security.authorization.AuthorizationManager;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.core.Authentication;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.access.intercept.RequestAuthorizationContext;

@Configuration(proxyBeanMethods = false)
@EnableWebSecurity
public class InvoiceSecurity {
    private final InvoiceService invoices;

    public InvoiceSecurity(InvoiceService invoices) {
        this.invoices = invoices;
    }

    @Bean
    SecurityFilterChain invoiceFilterChain(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(rules -> rules
                        .requestMatchers(HttpMethod.GET, "/invoices/{invoiceId}")
                        .access(canReadInvoice())
                        .requestMatchers(HttpMethod.POST, "/invoices/{invoiceId}/cancel")
                        .hasRole("ADMIN")
                        .anyRequest().denyAll()) // New routes need an explicit rule.
                .httpBasic(Customizer.withDefaults())
                .csrf(Customizer.withDefaults())
                .build();
    }

    private AuthorizationManager<RequestAuthorizationContext> canReadInvoice() {
        return (identity, request) -> {
            Authentication authentication = identity.get();
            if (hasAuthority(authentication, "ROLE_ADMIN")) {
                return new AuthorizationDecision(true);
            }
            if (!hasAuthority(authentication, "ROLE_CUSTOMER")) {
                return new AuthorizationDecision(false);
            }
            try {
                long invoiceId = Long.parseLong(request.getVariables().get("invoiceId"));
                return new AuthorizationDecision(invoices.isOwnedBy(
                        invoiceId, authentication.getName()));
            } catch (NumberFormatException invalidInvoiceId) {
                return new AuthorizationDecision(false);
            }
        };
    }

    private static boolean hasAuthority(Authentication authentication, String authority) {
        return authentication != null && authentication.getAuthorities().stream()
                .anyMatch(granted -> authority.equals(granted.getAuthority()));
    }
}
```

An `Authentication` is Spring Security's representation of an identity and its authorities. The manager gets it from a supplier because the framework can defer loading the identity until a rule needs it. The administrator check returns before any ownership lookup. A customer with an unparseable invoice ID is denied by this policy without a lookup; an administrator who uses the same malformed path can reach MVC's argument conversion and get a bad-request response. If a uniform malformed-ID response matters to your API, decide where validation belongs and test it for both identities.

The production configuration is explicitly imported so the slice does not accidentally test Boot's default rules instead. `@MockitoBean` supplies the invoice collaborator. Spring Security's `user(...)` helper sets up an authenticated test identity for a request; it does not check a password. The `csrf()` helper supplies a token that the real CSRF filter can accept. `useInvalidToken()` supplies one it must reject.

```mermaid
flowchart LR
    Test["InvoiceSecurityTest"] --> Setup["Test identity and token"]
    Setup --> MVC["MockMvcTester"]
    MVC --> Chain["Configured security filter chain"]
    Chain -->|"Customer read ownership check"| Mock["InvoiceService mock"]
    Chain -->|"Allowed request"| Dispatch["Spring MVC dispatch"]
    Dispatch -->|"Invoke matched handler"| Controller["InvoiceController"]
    Controller -->|"Read or cancel"| Mock
```
1. **InvoiceSecurityTest** chooses the **Test identity and token** for the policy decision it wants to isolate.
2. **Test identity and token** are attached to the request sent by **MockMvcTester**. Leaving either out is also a deliberate test input.
3. **MockMvcTester** submits the request through the **Configured security filter chain** that `InvoiceSecurity` built at context startup.
4. The chain's custom read authorization manager can consult the **InvoiceService mock** for a customer's ownership check. An allowed request continues to **Spring MVC dispatch**.
5. When MVC invokes **InvoiceController**, it uses the same **InvoiceService mock** to read or cancel. A test can therefore distinguish a policy lookup from execution of the protected operation.

```java
package com.example.billing;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.user;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

@WebMvcTest(InvoiceController.class)
@Import(InvoiceSecurity.class)
class InvoiceSecurityTest {
    private final MockMvcTester mvc;

    @MockitoBean
    private InvoiceService invoices;

    @Autowired
    InvoiceSecurityTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void guestIsChallengedBeforeReading() {
        assertThat(mvc.get().uri("/invoices/42"))
                .hasStatus(HttpStatus.UNAUTHORIZED)
                .containsHeader(HttpHeaders.WWW_AUTHENTICATE);
        verify(invoices, never()).read(42L);
    }

    @Test
    void customerCanReadTheirOwnInvoice() {
        when(invoices.isOwnedBy(42L, "alice")).thenReturn(true);
        when(invoices.read(42L)).thenReturn("Invoice 42");

        assertThat(mvc.get().uri("/invoices/42")
                .with(user("alice").roles("CUSTOMER")))
                .hasStatus(HttpStatus.OK)
                .hasBodyTextEqualTo("Invoice 42");
        verify(invoices).read(42L);
    }

    @Test
    void anotherCustomerCannotReadTheInvoice() {
        when(invoices.isOwnedBy(42L, "bob")).thenReturn(false);

        assertThat(mvc.get().uri("/invoices/42")
                .with(user("bob").roles("CUSTOMER")))
                .hasStatus(HttpStatus.FORBIDDEN);
        verify(invoices).isOwnedBy(42L, "bob");
        verify(invoices, never()).read(42L);
    }

    @Test
    void administratorCanReadWithoutOwnership() {
        when(invoices.read(42L)).thenReturn("Invoice 42");

        assertThat(mvc.get().uri("/invoices/42")
                .with(user("admin").roles("ADMIN")))
                .hasStatus(HttpStatus.OK)
                .hasBodyTextEqualTo("Invoice 42");
        verify(invoices, never()).isOwnedBy(42L, "admin");
    }

    @Test
    void customerWithValidCsrfTokenCannotCancel() {
        assertThat(mvc.post().uri("/invoices/42/cancel")
                .with(user("admin").roles("CUSTOMER"))
                .with(csrf())) // Reach the role check before asserting denial.
                .hasStatus(HttpStatus.FORBIDDEN);
        verify(invoices, never()).cancel(42L);
    }

    @Test
    void administratorWithoutCsrfTokenCannotCancel() {
        assertThat(mvc.post().uri("/invoices/42/cancel")
                .with(user("admin").roles("ADMIN")))
                .hasStatus(HttpStatus.FORBIDDEN);
        verify(invoices, never()).cancel(42L);
    }

    @Test
    void administratorWithInvalidCsrfTokenCannotCancel() {
        assertThat(mvc.post().uri("/invoices/42/cancel")
                .with(user("admin").roles("ADMIN"))
                .with(csrf().useInvalidToken()))
                .hasStatus(HttpStatus.FORBIDDEN);
        verify(invoices, never()).cancel(42L);
    }

    @Test
    void administratorWithValidCsrfTokenCanCancel() {
        assertThat(mvc.post().uri("/invoices/42/cancel")
                .with(user("admin").roles("ADMIN"))
                .with(csrf()))
                .hasStatus(HttpStatus.NO_CONTENT);
        verify(invoices).cancel(42L);
    }
}
```

`roles("ADMIN")` creates `ROLE_ADMIN`, which is what `hasRole("ADMIN")` expects in this configuration. When you need to supply an exact authority string rather than a role name, use the helper's `authorities(...)` method. Keep test names attached to policy outcomes, not to filter classes, so the names still describe the contract if the internals change.

**Key points**
- Import the real security configuration; replace the application collaborator, not the policy.
- Keep a valid CSRF token in a `POST` test meant to exercise a role rule.
- Assert successful side effects too; a success status alone does not prove that cancellation ran.

## Under the Hood

The test has two phases: building the application context and sending a request. The context is Spring's container of configured objects, called *beans*. On a startup that creates a new test context, Spring Test processes `@MockitoBean`, and the context can inject that mock into `InvoiceSecurity` and `InvoiceController`. The imported `InvoiceSecurity` builds the `SecurityFilterChain` once for that context. Subsequent requests use the built chain; they do not rerun the bean method.

`HttpSecurity` collects filter configuration and authorization rules. The authorization configuration builds a `RequestMatcherDelegatingAuthorizationManager` with an ordered list of matcher-and-manager pairs. The read rule holds the custom manager returned by `canReadInvoice()`. The cancellation rule holds a role check. The catch-all deny rule is last. This order matters because the manager delegates to the first matching rule, not the most specific match.

There are two separate first-match decisions. `FilterChainProxy`, the central servlet filter for Spring Security, first chooses a `SecurityFilterChain` from its list. A selected chain then has its own internal filters and authorization rules. This example has one chain that applies to all requests. Adding a higher-priority chain later can change which rules an invoice request reaches without changing any line inside `invoiceFilterChain`.

Now follow Bob's `GET /invoices/42` test. The diagram groups the individual filters under **Filters** to stay readable; the numbered trace names the ones that decide this request.

```mermaid
sequenceDiagram
    participant Test as Test
    participant MVC as MockMvc
    participant Proxy as FilterChainProxy
    participant Filters as Filters
    participant Store as InvoiceService
    Test->>MVC: Send Bob's GET
    MVC->>Proxy: Run servlet filters
    Proxy->>Filters: Use first matching chain
    Filters->>Store: Check owner for Bob
    Store-->>Filters: Not the owner
    Note over Filters: ExceptionTranslationFilter delegates to the AccessDeniedHandler, which sends 403
    Filters-->>Proxy: Return after sending 403
    Proxy-->>MVC: Return without dispatch
    MVC-->>Test: Expose response
```
1. **Test** builds Bob's request with `user("bob").roles("CUSTOMER")` and hands it to **MockMvc**. The helper prepares a `SecurityContext`, a carrier for the test `Authentication`, for the request to load.
2. **MockMvc** runs the configured servlet filters on the calling test thread for this synchronous request. It enters **FilterChainProxy** before the MVC servlet. This is not a direct call to `InvoiceController`.
3. **FilterChainProxy** picks the first matching `SecurityFilterChain` and invokes its **Filters** in order. `SecurityContextHolderFilter` sets up the context for this execution from a `SecurityContextRepository`, which is an abstraction for loading and saving security context state. The normal holder strategy makes the context available to code on the current thread.
4. Within **Filters**, `CsrfFilter` does not require a token for this `GET`, and `BasicAuthenticationFilter` has no Basic credentials header to process. `AuthorizationFilter` supplies the current `Authentication` lazily to the authorization manager. The first matching rule captures `42` as `invoiceId`. The custom rule calls **InvoiceService** with `42` and `bob`.
5. **InvoiceService** returns `false`. The custom manager returns a negative `AuthorizationDecision`, so `AuthorizationFilter` throws an access-denied exception instead of continuing down the chain.
6. **Filters** turn the exception into a response. `ExceptionTranslationFilter` wraps the downstream authorization check, catches the exception, and invokes an `AccessDeniedHandler` for this authenticated caller. The response status is set to `403` before control returns to **FilterChainProxy**.
7. **FilterChainProxy** returns to **MockMvc** without dispatching to the MVC servlet. The security context is cleared from the request thread as the filter chain unwinds; Bob's identity must not leak into the next request.
8. **MockMvc** exposes the response to **Test** through `MockMvcTester`. Mockito verifies that the service mock received `isOwnedBy(42L, "bob")` and did not receive `read(42L)`.

For the guest `GET`, `AnonymousAuthenticationFilter` supplies an anonymous identity when no real identity exists. That identity has neither invoice role. When the rule denies access, `ExceptionTranslationFilter` starts authentication instead of treating the guest like an authenticated customer. The `AuthenticationEntryPoint` is the component that starts that response; for the plain request in this test, the Basic entry point sends `401` with the challenge header.

For a `POST` with a missing or invalid token, the path is shorter. `CsrfFilter` checks the token against the expected value supplied by its `CsrfTokenRepository`, the component responsible for storing and loading the expected token. On a mismatch or missing token, the filter calls its access-denied handler directly and stops. It never reaches `AuthorizationFilter`. On the administrator success path, the token check passes, the role check grants access, and the chain reaches `DispatcherServlet`, the entry point for Spring MVC. MVC selects the mapped controller method, converts the path variable to `long`, invokes the method, and writes the `204` response.

### See It Yourself

Temporarily enable this level in your test `application.yml`. `TRACE` is the most detailed standard log level. Use it locally so the filter-by-filter detail does not drown out your normal test output.

```yaml
logging:
  level:
    org.springframework.security: TRACE
```

```bash
mvn -Dtest=InvoiceSecurityTest#customerWithValidCsrfTokenCannotCancel test
mvn -Dtest=InvoiceSecurityTest#administratorWithoutCsrfTokenCannotCancel test
```

Compare the two `403` responses by setting breakpoints in `CsrfFilter#doFilterInternal` and `AuthorizationFilter#doFilter`. The customer request reaches both; the administrator request with no token stops in the former. For Bob's read, put a breakpoint inside `canReadInvoice`'s returned lambda and inspect the captured path variable and the authenticated name.

**Key points**
- Chain selection and rule selection are distinct first-match decisions.
- Build the filter chain at context startup. At request time, run the selected chain until a filter stops it or it continues to MVC, and resolve the identity only when needed.
- A CSRF denial stops before authorization; an authorization denial stops before MVC dispatch.

## Catch False Positives Before They Ship

The easiest false positive in this suite is a test named `customerCannotCancel` that does not supply a CSRF token. Removing the administrator rule could leave that test green. The request was already denied for a reason unrelated to the rule you changed.

```mermaid
flowchart TD
    Test["Customer cancellation test"] --> Token["Valid CSRF token supplied?"]
    Token -->|"No"| Early["403 from CSRF"]
    Token -->|"Yes"| Rule["Cancellation role rule"]
    Rule -->|"Customer denied"| Role["403 from authorization"]
    Rule -->|"Customer allowed by mistake"| Write["Controller attempts cancellation"]
```
1. **Customer cancellation test** sends a `POST` as a customer. **Valid CSRF token supplied?** determines whether the request can reach the role rule.
2. With no valid token, **403 from CSRF** can make an assertion pass without proving anything about customer permissions.
3. With a valid token, **Cancellation role rule** evaluates the customer. The expected result is **403 from authorization**.
4. If a policy change allows the customer by mistake, the request reaches **Controller attempts cancellation**. The expected status and the absence of a `cancel` call no longer hold.

The following comparison is not a second suite to add. It shows the difference in the requests themselves. The wrong version is a valid CSRF test but an invalid authorization test. The right version has the same status assertion and makes it meaningful by supplying the missing prerequisite.

```java
package com.example.billing;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.user;

import org.springframework.http.HttpStatus;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

final class CancellationAssertionExamples {
    static void wrongForRolePolicy(MockMvcTester mvc) {
        assertThat(mvc.post().uri("/invoices/42/cancel")
                .with(user("alice").roles("CUSTOMER"))) // CSRF can reject first.
                .hasStatus(HttpStatus.FORBIDDEN);
    }

    static void rightForRolePolicy(MockMvcTester mvc) {
        assertThat(mvc.post().uri("/invoices/42/cancel")
                .with(user("alice").roles("CUSTOMER"))
                .with(csrf())) // A valid token lets authorization decide.
                .hasStatus(HttpStatus.FORBIDDEN);
    }
}
```

A particularly costly regression is an ownership rule that gets broader while the role check remains unchanged. For example, if every customer with `ROLE_CUSTOMER` can now read any invoice, your happy path still passes. The Bob test catches it. If your real application has tenants—separate customer organizations that use the same application—test a caller from another tenant as well. A fixture where all users belong to the same tenant cannot show that tenant isolation works.

The ownership lookup also puts a dependency on the request's critical path, the work that must finish before the response can proceed. Under load, requests checking ownership can pile up waiting for database connections. The mocked slice cannot see that. In the service implementation, prefer a narrow lookup keyed by invoice and owner over loading a customer and all their invoices. Measure denied traffic too: a valid identity requesting many invoices it does not own can still consume lookup capacity.

There is a consistency cost to checking ownership in one call and reading in another. If ownership can change between `isOwnedBy` and `read`, a successful check can be stale by the time the read executes. The example makes those two calls visible so the slice can teach their order. Where ownership is mutable, enforce the ownership condition in the protected data operation as well—for example, read by both invoice ID and owner in one database query for a customer. Test that data boundary separately. A mock returning `true` cannot prove the query actually applies the owner condition.

Finally, leave filters enabled for a security test. `@AutoConfigureMockMvc(addFilters = false)` is useful when a test deliberately excludes servlet filters, but it makes the endpoint test unsuitable as evidence about the security chain. Likewise, replacing the real ownership rule with a stub that always grants access tests the controller response, not the policy.

**Key points**
- When two failures share a status, make earlier checks pass to isolate the later one.
- A passing owner test needs a denied peer to prove that ownership matters.
- Mocked lookups cannot establish database cost, consistency, or tenant isolation.

## What Security Testing Is NOT

A slice can prove the invoice policy given a particular identity. It does not prove how the identity arrived, which security configuration is active in every deployment, or that the service stayed unchanged after a request crossed a real database boundary.

```mermaid
flowchart TD
    Boundary["What must be proved?"] -->|"Known identity and HTTP policy"| Slice["MVC security slice"]
    Boundary -->|"Credentials to identity"| Auth["Authentication integration test"]
    Boundary -->|"Proxy and deployment behavior"| Running["Running application test"]
```
1. **What must be proved?** asks you to choose the smallest test boundary that includes the behavior under test.
2. **Known identity and HTTP policy** leads to the **MVC security slice**. Supply the identity and verify the real filter and route decisions.
3. **Credentials to identity** leads to an **Authentication integration test**. Supply actual test credentials and verify that the configured authentication mechanism accepts, rejects, and assigns authorities correctly.
4. **Proxy and deployment behavior** leads to a **Running application test**. Send a real request through the components whose configuration or wire behavior is part of the claim.

### Not a Password Test

`user("admin").roles("ADMIN")` supplies the result of successful authentication, not the credentials. If an account is disabled in production or a password encoder is misconfigured, the helper still supplies a usable test identity. For HTTP Basic authentication, the alternative request helper is `httpBasic(...)`, which creates a credentials header instead. That request only proves what you intend when the context loads the real authentication configuration and you create a matching test account.

```java
package com.example.billing;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.httpBasic;

import org.springframework.http.HttpStatus;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

final class BasicAuthenticationAssertions {
    static void verifyCredentials(
            MockMvcTester mvc, String administrator, String validPassword) {
        assertThat(mvc.get().uri("/invoices/42")
                .with(httpBasic(administrator, validPassword))) // Send credentials.
                .hasStatus(HttpStatus.OK);

        assertThat(mvc.get().uri("/invoices/42")
                .with(httpBasic(administrator, validPassword + "-wrong")))
                .hasStatus(HttpStatus.UNAUTHORIZED);
    }
}
```

Use this assertion helper in an integration fixture with a real authentication provider, meaning the component that verifies credentials and returns the authenticated identity, and an invoice that the test administrator can read. It is not a drop-in replacement for the slice's `user(...)` calls. Keep most role-and-owner cases independent of password verification so an authentication failure does not obscure a policy regression.

### Not Proof of Deployment Behavior

Mock requests do not travel over a network. The slice cannot prove that a reverse proxy forwards an `Authorization` header, that a browser sends cookies under the expected conditions, or that the deployed application uses the intended configuration. A reverse proxy is a server that accepts client requests and forwards them to the application. If header forwarding is the concern, test through that proxy. A random-port application test that bypasses it still cannot answer the question.

### Not a Substitute for Checking State

`verify(invoices, never()).cancel(42L)` verifies that the mock did not receive a cancellation call with invoice ID `42`. It does not inspect the invoice row, an audit log, or a message that a different component might have emitted. Conversely, verifying that cancellation was called on an allowed request does not prove that a real cancellation commits. When the business promise is “a denied cancellation leaves the invoice unchanged,” use a focused integration test that reads persisted state before and after the request.

**Key points**
- A supplied identity skips credential verification and authority mapping.
- Mock servlet tests do not exercise proxies, network transport, or browser behavior.
- A mock verifies a call boundary; a persistence assertion verifies a durable outcome.

## Putting It All Together

Start with one operation worth protecting: cancel invoice `42`. Write the administrator success test first so you know the route, controller, and service call are reachable. Then keep the username fixed and supply a valid CSRF token in both requests, changing only the role from `ADMIN` to `CUSTOMER`. The token values need not be identical. Return to the administrator and remove or corrupt the token to pin down CSRF independently.

For reads, keep the customer role and invoice ID the same and switch Alice to Bob. That is the comparison that exposes a missing ownership rule. Keep the guest read separate so its challenge is not confused with a CSRF check. Name each test by the condition you vary and the outcome the caller should observe.

```mermaid
flowchart LR
    Policy["Invoice policy"] --> Pair["Paired allow and deny tests"]
    Pair --> Slice["Real rules in MVC slice"]
    Slice --> Gaps["List what the slice cannot prove"]
    Gaps --> Checks["Add targeted integration checks"]
```
1. **Invoice policy** states who may read or cancel an invoice and what a cancellation request must include.
2. **Paired allow and deny tests** vary one condition at a time: role, owner, authentication, or token.
3. **Real rules in MVC slice** verifies that each request receives the intended response and either reaches or does not reach the protected operation.
4. **List what the slice cannot prove** distinguishes known gaps, such as credential verification or committed database state, from behaviors already covered.
5. **Add targeted integration checks** covers only the gaps that matter to this application, instead of repeating the entire authorization suite with more infrastructure.

Run the focused suite during development and with the rest of the tests in your build:

```bash
mvn -Dtest=InvoiceSecurityTest test
mvn test
```

When a security test fails, classify the failure before changing the expected status. A `401` on the owner path points first to identity setup. A `403` on the administrator cancellation path calls for checking the token and the authority separately. A `204` on the customer cancellation path is a policy failure, even if the test double cannot persist anything. Check which step made the decision, then fix that step.

**Key points**
- Pair each security denial with an allowed request that varies one condition.
- Test response and side effect together at the HTTP boundary.
- Add broader tests for missing evidence, not to duplicate the slice.
