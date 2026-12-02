# Request Authorization Rules

On Monday, North Pier’s support team gets an invoice API. A Java controller can look up an invoice or issue a refund. The team adds one Spring Security rule: every caller must sign in. The first smoke test passes because an unsigned request cannot look up an invoice.

On Tuesday, a support agent who can read invoices discovers that the same account can issue refunds. The application knows who sent the request. What it never asked was whether that caller could perform this operation. Knowing who is calling is *authentication*. Deciding what that caller may do is *authorization*.

The team replaces the sign-in-only rule with rules for individual operations. A `GET` to `/api/invoices/42` requires the permission named `invoice:read`. A `POST` to `/api/invoices/42/refunds` requires `invoice:refund`. Spring Security exposes the caller’s permissions as `GrantedAuthority` objects on the `Authentication`. In this example, each authority has a string name, such as `invoice:read`.

By Friday, the team can tell what happens to a new endpoint before it ships. If no rule explicitly allows it, Spring Security denies it. The rules answer the question the controller should not have to answer on every call: may this caller reach this operation at all?

**A request authorization rule pairs a test for an incoming HTTP request with a decision about whether that request may proceed.**

## Design the Rule List

Start with the operation, not just the URL prefix. A prefix such as `/api/invoices/` tells you which part of the application owns the request. It does not tell you whether the caller wants to read a record or change it. An HTTP method, such as `GET` or `POST`, is part of the operation’s identity.

A *request matcher* tests whether a request belongs to a rule. It can check the method and the path together. For example, the pattern `/api/invoices/{invoiceId}` matches a path with one segment in place of `{invoiceId}`. It does not check that the segment is a number, that the invoice exists, or that the caller owns it.

Spring Security checks request matchers in the order you declare them. The first match selects the decision. A denial from that decision does not send the request on to the next rule. Put differently, the list is not a collection of conditions that all apply to the same request.

```mermaid
flowchart TD
    Start["Incoming request"] --> Read["GET invoice path?"]
    Read -->|Yes| ReadRule["Require invoice:read"]
    Read -->|No| Refund["POST refund path?"]
    Refund -->|Yes| RefundRule["Require invoice:refund"]
    Refund -->|No| Deny["Deny every other request"]
```

1. **Incoming request** supplies the method and path to test.
2. **GET invoice path?** checks both parts of the read operation. On **Yes**, **Require invoice:read** decides whether the caller can proceed; the refund rule is not consulted.
3. On **No**, **POST refund path?** tests for the write operation. On **Yes**, **Require invoice:refund** makes the decision without consulting the last rule.
4. On **No**, **Deny every other request** closes the list. A new HTTP method or route gets no access just because it sits under the invoice prefix.

Use `permitAll()` for an intentionally public operation. Use `authenticated()` when identifying the caller is the whole requirement. Use `hasAuthority("invoice:read")` when the operation needs that exact permission. Use `denyAll()` when the request must not proceed regardless of who sent it. Those four choices express different policies; do not substitute one for another just to make a test pass.

An explicit `HEAD` request illustrates the value of matching the method. Spring MVC can serve `HEAD` through a `GET` mapping, but a security matcher restricted to `GET` does not match `HEAD`. In this policy, `HEAD` reaches the final denial. If clients need it, authorize it deliberately and test it.

**Key points**
- Match the method and path when they identify different operations.
- The first match decides; a denial does not fall through.
- End with `anyRequest().denyAll()` when every allowed operation must be named.

## Build the Invoice Policy

This example uses a Spring Boot MVC application with `spring-boot-starter-webmvc`, `spring-boot-starter-security`, and an application class in `com.example.invoice` or a parent package. The configuration below assumes Spring Security can already authenticate callers and supply the invoice authorities. HTTP Basic is the authentication mechanism chosen for this sample. It carries credentials in a request header; this lesson does not configure a user store.

The sample leaves Spring Security’s cross-site request forgery protection enabled. *Cross-site request forgery*, or *CSRF*, is when another site induces a browser to send a request with credentials the browser can supply. A refund test therefore needs to meet two independent requirements: the request needs a valid CSRF token, and the caller needs `invoice:refund`. Do not disable the first check just to demonstrate the second.

```java
package com.example.invoice;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class InvoiceSecurityConfiguration {

    @Bean
    SecurityFilterChain invoiceSecurityFilterChain(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(rules -> rules
                .requestMatchers(HttpMethod.GET, "/api/invoices/{invoiceId}")
                    .hasAuthority("invoice:read")
                .requestMatchers(HttpMethod.POST, "/api/invoices/{invoiceId}/refunds")
                    .hasAuthority("invoice:refund")
                .anyRequest().denyAll());
        http.httpBasic(Customizer.withDefaults());
        return http.build();
    }
}
```

The *security filter chain* is an ordered set of filters that run before the MVC controller. The configuration above defines one chain without restricting which requests enter it. Within that chain, the rules select an authorization decision. This distinction matters: the matcher passed to `requestMatchers` does not select a filter chain.

The controller intentionally returns sample data and has no payment side effect. It gives you two concrete destinations for testing the policy without involving a database or payment provider. A `204 No Content` from the refund route means the stub handler completed, not that any money moved.

```java
package com.example.invoice;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/invoices")
public class InvoiceController {

    @GetMapping("/{invoiceId}")
    public InvoiceView findInvoice(@PathVariable("invoiceId") long invoiceId) {
        return new InvoiceView(invoiceId, 12_500, "USD");
    }

    @PostMapping("/{invoiceId}/refunds")
    public ResponseEntity<Void> issueRefund(@PathVariable("invoiceId") long invoiceId) {
        return ResponseEntity.noContent().build();
    }

    public record InvoiceView(long invoiceId, long amountInCents, String currency) {
    }
}
```

```mermaid
flowchart LR
    Read["GET /api/invoices/42"] --> ReadRule["Require invoice:read"]
    Write["POST /api/invoices/42/refunds"] --> Csrf["Check CSRF token"]
    Csrf -->|Valid| WriteRule["Require invoice:refund"]
    Csrf -->|Invalid or missing| Forbidden["403 Forbidden"]
    ReadRule -->|Granted| Find["findInvoice"]
    WriteRule -->|Granted| Issue["issueRefund"]
```

1. **GET /api/invoices/42** reaches **Require invoice:read** on the normal request path. On **Granted**, MVC calls **findInvoice**, which returns the sample invoice.
2. **POST /api/invoices/42/refunds** reaches **Check CSRF token** before the authorization rule can run.
3. On **Valid**, the request can reach **Require invoice:refund**. On **Granted**, MVC calls **issueRefund**, which returns an empty `204` response.
4. On **Invalid or missing**, **Check CSRF token** returns **403 Forbidden** without checking the refund authority. A rejection by either authority rule also stops the request before MVC; the next section shows how that rejection becomes a response.

Keep authority names tied to operations the application actually distinguishes. One authority per endpoint creates busywork when several endpoints genuinely share the same access policy. One `invoice:manage` authority for both reading and refunding would give up a distinction this team needs. Choose names based on which operations must be granted and revoked independently.

**Key points**
- Put a named decision next to each protected operation.
- `hasAuthority` checks the exact string; it does not add a prefix.
- A valid authority does not bypass CSRF or another earlier filter.

## Under the Hood

There are two timelines. At startup, Spring Security turns the configuration into matchers, authorization managers, and filters. On each request, those existing objects examine a servlet request and the caller’s security state. It does not rebuild the rule list for each invoice lookup.

### What Startup Builds

Boot wires Spring Security into the servlet container through a `DelegatingFilterProxy`. That servlet filter delegates to the Spring bean named `springSecurityFilterChain`, typically a `FilterChainProxy`. Do not confuse that bean with the `SecurityFilterChain` returned by `invoiceSecurityFilterChain`. `FilterChainProxy` selects a chain; a `SecurityFilterChain` supplies the filters for a request that matches it.

Inside the bean method, `authorizeHttpRequests` configures an `AuthorizeHttpRequestsConfigurer`. Each call to `requestMatchers` supplies the test for an entry; the call to `hasAuthority` supplies that entry’s authorization decision. Spring Security 7 uses `PathPatternRequestMatcher` for these method-and-path declarations, with the path pattern parsed when the matcher is built. The two authority decisions use `AuthorityAuthorizationManager`. The terminal `anyRequest` entry matches every request left in this chain and supplies a deny decision.

When `http.build()` assembles the chain, the configurer creates a `RequestMatcherDelegatingAuthorizationManager` from the ordered matcher-to-manager entries and places an `AuthorizationFilter` in the chain. Think of the resulting data structure as an ordered list of pairs, not a map keyed by URL and not a tree that finds the most specific path. Reordering the declarations changes the list and can change the policy.

### What One Request Does

Consider a synchronous `GET /api/invoices/42` for which HTTP Basic has already authenticated a caller with `invoice:read`. A *security context* holds the current caller’s `Authentication`, which contains the principal and granted authorities. With Spring Security’s default holder strategy, the context is available through `SecurityContextHolder` on the servlet request thread. `SecurityContextHolderFilter` sets up access to the context and clears the holder as the request unwinds so a reused thread does not carry the caller into the next request.

```mermaid
sequenceDiagram
    participant Proxy as Chain proxy
    participant Filter as Authz filter
    participant Rules as Rule manager
    participant Check as Authority check
    participant MVC as MVC handler
    Proxy->>Filter: Run selected chain
    Filter->>Rules: Authorize request
    Rules->>Rules: Match GET invoice path
    Rules->>Check: Check invoice:read
    Check-->>Rules: Grant
    Rules-->>Filter: Return grant
    Filter->>MVC: Continue to MVC
```

1. **Chain proxy** is `FilterChainProxy`. It selects the first matching `SecurityFilterChain` and starts its filters. **Run selected chain** abbreviates the earlier filters, including the authentication processing that succeeds in this example, before the chain reaches **Authz filter**.
2. **Authz filter** is `AuthorizationFilter`. **Authorize request** calls the **Rule manager**, passing the servlet request and a supplier that can retrieve the current `Authentication`. A supplier is a function that returns a value when called; the filter does not have to fetch the value up front.
3. **Rule manager** is `RequestMatcherDelegatingAuthorizationManager`. **Match GET invoice path** shows it testing the first entry against the method and parsed path. The matcher returns a result that can include variables such as `invoiceId=42`. Since this entry matches, the manager does not examine the refund or fallback entries.
4. **Check invoice:read** invokes the matched **Authority check**, implemented by `AuthorityAuthorizationManager`. It uses the supplier to get the caller and checks the granted authority strings. It does not use `invoiceId` in this policy and does not query the invoice database. **Grant** returns the successful decision to **Rule manager**.
5. **Return grant** sends that decision back to **Authz filter**. **Continue to MVC** means the filter calls the rest of the servlet chain, not the controller directly. The **MVC handler** is reached through `DispatcherServlet`, which routes the request and converts the path variable to `long` before `findInvoice` runs.

The authorization step is synchronous here. There is no authorization worker pool and no remote permission lookup in these particular rules. The matchers are reused, and the manager walks the list until one matches. A request that reaches the last entry incurs the earlier match attempts. The authentication mechanism may have its own costs; they are separate from scanning the rule list and checking the caller’s authorities.

The supplier also explains why a `permitAll()` or `denyAll()` decision does not need to retrieve the caller from the session just to make that decision. It does not mean the whole filter chain avoids session access. An earlier filter or a later application action may still need it.

### How a Denial Becomes a Response

If the selected authorization manager denies access, `AuthorizationFilter` throws an `AccessDeniedException` subtype instead of continuing to MVC. `ExceptionTranslationFilter` wraps that part of the chain and handles the exception. It does not choose which invoice authority is required; that question has already been answered.

For an authenticated Basic caller who lacks `invoice:read`, the access-denied handler normally sends `403 Forbidden`. For a plain unsigned `GET` to the same route, Spring Security recognizes the anonymous caller and starts authentication through an `AuthenticationEntryPoint`. In this example that means `401 Unauthorized` with an HTTP Basic challenge. The distinction tells the client whether presenting credentials is the next step or whether the credentials already presented do not grant access.

Those statuses are not a lookup table for all failures. Incorrect Basic credentials can fail in the authentication filter before authorization runs. A refund `POST` with no valid CSRF token can get `403` before the caller’s refund authority is checked. To diagnose a rejection, identify the component that stopped the request before changing a rule.

### See It Yourself

Temporarily add this logging configuration to `application.yml` in a local environment:

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
    org.springframework.security.web.access.intercept.RequestMatcherDelegatingAuthorizationManager: TRACE
```

Send the same `GET` as a reader and as a refund-only caller. The filter-chain trace shows which filters run; the manager trace shows the authorization check chosen for the request. For the exact boundary, put a breakpoint in `AuthorizationFilter.doFilter` and step into `RequestMatcherDelegatingAuthorizationManager.authorize`. Compare a failed authority check with a missing CSRF token on the `POST`: in the latter case, the request can stop before either breakpoint. Turn the trace off after debugging; request paths can contain identifiers, and per-request trace logging adds noise and work under load.

**Key points**
- `FilterChainProxy` selects the chain; the rule manager selects a decision within it.
- The matcher list is built at startup and traversed on the request thread.
- An authority failure stops the chain before MVC; an earlier filter may stop it sooner.
- Diagnose the rejecting component before changing a rule.

## Keep the Policy Correct in Production

The most dangerous ordering error does not necessarily produce a startup failure. Suppose a developer adds a convenient rule for the invoice area above the named decisions. It looks like a general requirement to sign in before enforcing the specific permissions. In fact, it replaces those decisions for requests it matches.

This is the wrong configuration. It is an alternative to the earlier configuration, not a second bean to load alongside it.

```java
package com.example.invoice;

import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

public final class MisorderedInvoiceSecurity {

    private MisorderedInvoiceSecurity() {
    }

    public static SecurityFilterChain build(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(rules -> rules
                .requestMatchers("/api/invoices/**").authenticated() // Shadows both rules below.
                .requestMatchers(HttpMethod.GET, "/api/invoices/{invoiceId}")
                    .hasAuthority("invoice:read")
                .requestMatchers(HttpMethod.POST, "/api/invoices/{invoiceId}/refunds")
                    .hasAuthority("invoice:refund")
                .anyRequest().denyAll());
        http.httpBasic(Customizer.withDefaults());
        return http.build();
    }
}
```

With that ordering, a signed-in reader who sends a valid CSRF token can reach the refund stub and get `204`. With `InvoiceSecurityConfiguration`, the same request gets `403` because it reaches the refund rule and the caller lacks `invoice:refund`. The fix is to remove the broad grant, not merely move it down. If it remains below the two rules, other invoice operations can still inherit it.

```mermaid
flowchart TD
    Request["Reader posts refund with valid CSRF"] --> Broad["Broad sign-in rule first"]
    Request --> Exact["Exact refund rule"]
    Broad --> SignIn["Reader is signed in"]
    SignIn --> Handler["Refund handler returns 204"]
    Exact --> Missing["Reader lacks invoice:refund"]
    Missing --> Denied["403 Forbidden"]
```

1. **Reader posts refund with valid CSRF** holds the request constant so that only the rule selection changes.
2. With **Broad sign-in rule first**, the prefix matches and **Reader is signed in** satisfies the decision. **Refund handler returns 204** means the request got past security without ever testing the refund authority.
3. With **Exact refund rule**, the method and path select the operation-specific decision. **Reader lacks invoice:refund** makes that decision a denial. **403 Forbidden** is returned instead of calling the handler.

### Account for Paths and Dispatches

A servlet *dispatch* is one pass of a request to a servlet or other application resource. One client request can cause another dispatch, for example when the container renders an error. Spring Security can authorize that dispatch too. With Boot’s default error handling and an otherwise all-deny fallback, an error dispatch may be denied instead of rendering the response you expected. Test a failing controller call as well as a working one, especially if your client relies on a structured error response.

If error dispatches need to render, make that an explicit policy choice. Spring Security lets you put `dispatcherTypeMatchers(DispatcherType.ERROR).permitAll()` ahead of the terminal denial, using `jakarta.servlet.DispatcherType`. That targets the error dispatch, rather than making all direct HTTP requests to `/error` public. Review what the error handler returns before adding the exception. A permission to render an error should not expose internal exception details.

Paths also need to match the deployment. A *context path* is the prefix under which the servlet container mounts the entire application. A client may call `/billing/api/invoices/42` while the application is mounted at context path `/billing`; it does not follow that `/billing` belongs in the security pattern. `PathPatternRequestMatcher` matches a path relative to the context path. A gateway that rewrites a prefix before sending a request is a separate concern: test what the application actually receives rather than copying the public URL into a rule.

### Budget for Request Volume

The two path checks in this sample do not call out to another service. Replacing them with an authorization manager that calls a permissions API on every request changes the cost of the design. If that API slows down, servlet requests wait for it. Under enough concurrent traffic, those waits can exhaust capacity even while the invoice database is healthy.

Keep request-level rules cheap when they can operate on already granted authorities. When a decision truly needs current business data, put it where the business operation can share its data access and handle failure explicitly. A cache of remote decisions is not a free fix: it can continue granting access after a permission is revoked. Never turn a timeout into a grant just to preserve availability.

**Key points**
- A broad rule above a narrow rule can silently replace the narrow decision.
- Removing a broad grant is safer than moving it when unknown routes must stay denied.
- Test the paths and error dispatches your deployment actually produces.
- A network call inside a request rule adds latency and a dependency to protected traffic.

## What Request Authorization Is NOT

A request rule has a narrow job: decide whether the HTTP request may continue through this chain. Three other questions still matter even when the rule says yes.

```mermaid
flowchart TD
    Rule["Request authorization"] -->|Does not establish| Identity["Caller identity"]
    Rule -->|Does not prove| Scope["Access to invoice 42"]
    Rule -->|Does not select| Chain["Security filter chain"]
```

1. **Request authorization** makes a decision about the servlet request using the inputs available at that point in the chain.
2. **Does not establish** points to **Caller identity** because authentication establishes identity. A rule may require an authenticated caller, but it does not verify a password itself.
3. **Does not prove** points to **Access to invoice 42** because the example’s authority permits the kind of operation, not this particular record.
4. **Does not select** points to **Security filter chain** because the chain was selected before its authorization rules ran.

### Not an Authentication Mechanism

`authenticated()` does not configure how a caller signs in. It checks whether Spring Security already treats the caller as authenticated. If you omit a mechanism accepted by your clients, adding `authenticated()` to another rule will not fix the resulting challenge.

Conversely, `permitAll()` grants access at the authorization step. It does not take the request out of the security chain. An invalid Basic header can still fail authentication before a public rule runs. A browser request still encounters the filters installed for that chain, including applicable CSRF protection and response header handling.

### Not Proof of Record Ownership

A caller with `invoice:read` gets past the route rule for `/api/invoices/42` and `/api/invoices/43`. The `{invoiceId}` placeholder tells the matcher which shape it matched. It says nothing about who owns either invoice. In a multi-tenant application, a *tenant* is a customer or organization whose records must be isolated from others.

The application still needs a tenant-scoped lookup or another check at the business boundary. That check belongs close to the data access, where the code knows the caller’s tenant and the target record. For a write, it must hold when the change is made, not just when an earlier filter assessed the URL. This also matters when a scheduled job or message consumer invokes the same business operation without passing through the HTTP chain.

### Not a Filter Chain Selector

`requestMatchers(...)` chooses an authorization entry within a selected chain. `securityMatcher(...)` restricts the requests to which the whole chain applies. The two kinds of matcher run at different times and answer different questions.

In this lesson, the single chain covers all requests, but its fallback applies only to requests that reach authorization. For example, the default `LogoutFilter` can handle `POST /logout` with a valid CSRF token before `AuthorizationFilter` runs. If you later scope a chain to `/api/**`, its `anyRequest().denyAll()` does not protect a request outside `/api/**`. A different chain must cover those requests. If none matches, Spring Security does not apply a security filter chain to the request.

**Key points**
- `authenticated()` checks existing authentication; it does not create it.
- A path variable is not an ownership check.
- `permitAll()` does not skip the chain.
- A chain’s fallback rule only applies to requests that enter that chain.

## Putting It All Together

Write tests for outcomes you want to prevent, not just for the caller you expect to succeed. A read test with `invoice:read` passes even when the misordered rule grants access to every signed-in user. The test that catches the policy regression is a reader trying to refund with a valid CSRF token.

The MVC slice below loads `InvoiceController` and imports the real security configuration. A *test slice* starts the parts of the application needed for one kind of test, rather than starting the whole application. Add `spring-boot-starter-webmvc-test` and `spring-boot-starter-security-test` to the test dependencies. The latter supplies `spring-security-test` and Boot’s security test auto-configuration. `MockMvcTester` makes assertions against requests run through MVC and its configured filters without opening a server port.

`@WithMockUser` supplies the caller’s test authentication and exact authority values, so these tests isolate authorization rather than password verification. The refund tests use `csrf()` to satisfy the earlier filter. The unsigned read test uses no mock user and exercises the challenge configured by HTTP Basic.

```java
package com.example.invoice;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpStatus;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;

@WebMvcTest(InvoiceController.class)
@Import(InvoiceSecurityConfiguration.class)
class InvoiceAuthorizationTests {

    private final MockMvcTester mvc;

    @Autowired
    InvoiceAuthorizationTests(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    @WithMockUser(authorities = "invoice:read")
    void readerCanRead() {
        assertThat(mvc.get().uri("/api/invoices/42"))
                .hasStatus(HttpStatus.OK);
    }

    @Test
    @WithMockUser(authorities = "invoice:refund")
    void refundOperatorCannotReadWithoutReadAuthority() {
        assertThat(mvc.get().uri("/api/invoices/42"))
                .hasStatus(HttpStatus.FORBIDDEN);
    }

    @Test
    @WithMockUser(authorities = "invoice:read")
    void readerCannotRefundEvenWithValidCsrf() {
        assertThat(mvc.post().uri("/api/invoices/42/refunds").with(csrf()))
                .hasStatus(HttpStatus.FORBIDDEN); // Tests the authority, not the token.
    }

    @Test
    @WithMockUser(authorities = "invoice:refund")
    void refundOperatorCanRefundWithValidCsrf() {
        assertThat(mvc.post().uri("/api/invoices/42/refunds").with(csrf()))
                .hasStatus(HttpStatus.NO_CONTENT);
    }

    @Test
    @WithMockUser(authorities = "invoice:refund")
    void refundOperatorStillNeedsCsrfToken() {
        assertThat(mvc.post().uri("/api/invoices/42/refunds"))
                .hasStatus(HttpStatus.FORBIDDEN);
    }

    @Test
    void unsignedReaderGetsBasicChallenge() {
        var result = mvc.get().uri("/api/invoices/42").exchange();
        assertThat(result).hasStatus(HttpStatus.UNAUTHORIZED);
        assertThat(result.getResponse().getHeader("WWW-Authenticate"))
                .isEqualTo("Basic realm=\"Realm\"");
    }

    @Test
    @WithMockUser(authorities = {"invoice:read", "invoice:refund"})
    void unlistedRouteIsDeniedEvenWithBothAuthorities() {
        assertThat(mvc.get().uri("/api/invoices/42/audit"))
                .hasStatus(HttpStatus.FORBIDDEN);
    }
}
```

```mermaid
flowchart TD
    Cases["Policy tests"] --> Read["Read with and without authority"]
    Cases --> Refund["Refund with valid CSRF"]
    Cases --> NoCsrf["Refund without CSRF"]
    Cases --> Unsigned["Unsigned read"]
    Cases --> Unlisted["Unlisted audit path"]
    Read --> ReadResult["200 or 403"]
    Refund --> RefundResult["204 or 403"]
    NoCsrf --> CsrfResult["403"]
    Unsigned --> Challenge["401 with Basic challenge"]
    Unlisted --> Denial["403 from fallback"]
```

1. **Policy tests** make requests through the real filter chain instead of calling controller methods directly.
2. **Read with and without authority** yields **200 or 403**: the reader is allowed, while a signed-in refund operator without the read authority is denied.
3. **Refund with valid CSRF** yields **204 or 403**: the refund operator reaches the stub, while the reader does not. Both requests meet the token requirement.
4. **Refund without CSRF** yields **403** even though the caller has the refund authority. The request stops at the earlier check.
5. **Unsigned read** yields **401 with Basic challenge**. The request needs authentication, not a different route.
6. **Unlisted audit path** yields **403 from fallback** even with both authorities. MVC does not get to decide whether there is a handler for that path.

The review question for each new route is now concrete: which method and path identify it, which caller should pass, and which plausible caller must fail? Add the rule and its denial test together. Keep record-level checks in the business operation and test them there. That leaves the request policy small enough to review while making each permission boundary observable.

**Key points**
- Test a caller with the right authority and one with a plausible but wrong authority.
- Satisfy earlier filters when you want to measure the authorization decision.
- Test the fallback with an unmatched request, and check each new route for overlap with existing allow rules.
- Keep the HTTP permission test separate from the business data permission test.
