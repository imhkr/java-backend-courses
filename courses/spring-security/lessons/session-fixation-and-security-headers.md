# Session Fixation and Security Headers

Northstar Billing lets customers build an invoice search before they sign in. It stores the draft in an HTTP session: a set of values kept on the server and looked up using an identifier sent by the browser. When Mina signs in, she expects to keep her search and gain access to her invoices.

The first version keeps the same session identifier through sign-in. That makes the draft easy to preserve, but it also means that anyone who already knows that identifier could inherit Mina’s signed-in session. The password check was correct. The mistake was letting the old identifier cross from anonymous access to authenticated access.

The team changes the identifier after successful sign-in. Mina keeps her draft because the server keeps the session and its attributes, but it no longer accepts the old identifier as a reference to that session. The cookie, which is how the browser carries the identifier between requests, now holds the replacement.

Northstar also sends security headers: HTTP response fields that instruct the browser to enforce rules the server cannot enforce on its own. The browser learns to reject framing of the billing pages, respect their declared content types, and use HTTPS for future visits. Those rules do not rotate a session identifier, and rotating an identifier does not set those rules.

**Session fixation protection replaces the pre-login session identifier at authentication, while security headers tell the browser which restrictions to enforce on a response or a site.**

## Protect the Sign-In Boundary

Treat sign-in as a change in what the session can do, not just a change in what the page displays. Before sign-in, Northstar’s session holds a search draft. After sign-in, it can also hold a security context, Spring Security’s record of the current authentication. A request associated with that context can access invoices if it passes the application’s authorization rules.

Session fixation is the failure to break the link between an identifier already known to someone else and the session that gains authenticated access. The important condition is not merely that an anonymous identifier exists. It is that the server continues to accept that *same* identifier for the now-authenticated session.

```mermaid
flowchart LR
    Draft["Anonymous session"]
    Login["Successful sign-in"]
    Same["Unchanged ID"]
    Rotate["Replacement ID"]
    Exposure["Old ID still grants access"]
    Retired["Old ID no longer resolves"]
    Draft --> Login
    Login --> Same
    Login --> Rotate
    Same --> Exposure
    Rotate --> Retired
```
1. **Anonymous session** holds Mina’s search draft and is identified by the value in her browser’s session cookie.
2. **Successful sign-in** verifies Mina’s credentials. This is the point where the application must stop relying on the anonymous identifier.
3. **Unchanged ID** is the unsafe design. The same identifier still points to the session after sign-in.
4. **Replacement ID** is the safe design for this application. The container changes the identifier while retaining the session and its attributes.
5. **Old ID still grants access** is the consequence of the unchanged-ID path: the server can resolve a previously known identifier to Mina’s authenticated session.
6. **Old ID no longer resolves** is the consequence of the replacement-ID path: that identifier no longer resolves to Mina’s session, even though her draft remains available to her browser.

On a modern servlet container, Spring Security protects this boundary by default with `changeSessionId`. A servlet container, such as the embedded Tomcat used here, manages HTTP requests, responses, and sessions. Its identifier-change operation keeps the existing session rather than copying the draft into a new one. If there is no existing session, there is no pre-login identifier to rotate; the normal sign-in flow can still create a session to save the authentication.

Keeping attributes is a product decision as well as a framework default. A search draft is reasonable to carry forward. A cached authorization decision or an anonymous tenant selection is not proof that Mina can access the selected account. Check access against the authenticated user, and discard pre-login values that should not cross the boundary. If the application needs a fresh session instead, Spring Security’s `newSession` option starts one without carrying ordinary application attributes. That is a different user experience, not a stronger substitute for authorization.

**Key points**
- Rotate an existing session identifier when anonymous access becomes authenticated access.
- Preserve convenience data only if it is safe to carry across sign-in.
- A session identifier locates a session; it does not prove ownership of an invoice.

## Configure the Two Defences

Use `spring-boot-starter-webmvc` and `spring-boot-starter-security`. For this example, Boot’s development user and Spring Security’s generated sign-in page are enough; the lesson is about what happens after credentials are accepted, not how passwords are stored. Replace the development account with your application’s authentication setup before deployment.

A `SecurityFilterChain` is an ordered set of servlet filters for matching requests. The configuration below enables form sign-in, requires authentication on `/billing`, and makes identifier rotation explicit so reviewers can see that the boundary is intentional. The configuration adds a Content Security Policy (CSP), a browser policy that controls what a page may load and which sites may embed it. The narrow example serves plain text and a generated login form, not an application with external scripts or fonts.

```mermaid
flowchart LR
    Browser["Browser"]
    Chain["Security filters for GET /billing"]
    Gate["Authorization decision"]
    Redirect["302 redirect with applicable security headers"]
    LoginChain["Security filters for GET /login"]
    Login["Generated sign-in page with applicable security headers"]
    Billing["Billing response with applicable security headers"]
    Browser -->|"GET /billing"| Chain
    Chain --> Gate
    Gate -->|"Sign-in required: login entry point"| Redirect
    Gate -->|"Access granted: controller"| Billing
    Redirect --> Browser
    Browser -->|"Follow redirect: GET /login"| LoginChain
    LoginChain --> Login
    Login --> Browser
    Billing --> Browser
```
1. **Browser** requests `/billing`, carrying its session cookie if it has one.
2. **Security filters** make any saved authentication available before authorization.
3. **Authorization decision** checks whether the caller is authenticated. For an anonymous caller, Spring Security invokes the login entry point, which returns a **302 redirect** to `/login`. An authenticated caller reaches the controller and gets the plain-text **Billing response**.
4. The browser follows the redirect with a new `GET /login`. The same chain handles that request, and the login-page filter serves the **Generated sign-in page**.
5. Each response carries its applicable security headers, including the redirect.

```java
package com.example.billing;

import static org.springframework.security.config.Customizer.withDefaults;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class BillingSecurity {

    @Bean
    SecurityFilterChain billingFilterChain(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(requests -> requests
                        .requestMatchers("/billing").authenticated()
                        .anyRequest().denyAll())
                .formLogin(login -> login.defaultSuccessUrl("/billing").permitAll())
                .sessionManagement(sessions -> sessions
                        .sessionFixation(fixation -> fixation.changeSessionId())) // Keep the draft, not the ID.
                .headers(headers -> headers
                        .contentSecurityPolicy(policy -> policy.policyDirectives(
                                "default-src 'self'; style-src 'self' 'unsafe-inline'; "
                                        + "object-src 'none'; base-uri 'none'; "
                                        + "frame-ancestors 'none'; form-action 'self'")))
                .csrf(withDefaults())
                .build();
    }
}
```

The login configuration permits Spring Security’s login endpoints despite the deny-by-default rule. Cross-site request forgery (CSRF) is when another site causes the browser to send an unwanted request using credentials it already carries. The example leaves Spring Security’s CSRF protection enabled; the generated form includes the required token. Identifier rotation does not replace that check.

For most resources, the policy uses CSP’s `'self'` match. It covers the document’s own origin and permits certain same-host secure upgrades, such as HTTP to HTTPS on the schemes’ default ports. The example’s `style-src` allows inline styles, but the generated sign-in page uses a same-origin stylesheet and does not need that exception. Allowing inline styles does not allow inline scripts. `object-src 'none'` blocks embedded objects, `base-uri 'none'` prevents a document from setting a different base for relative URLs, `frame-ancestors 'none'` forbids embedding the page, and `form-action 'self'` requires form submission targets to match CSP’s `'self'` source. CSP is opt-in in Spring Security; setting it here adds to the default header writers rather than replacing them.

```java
package com.example.billing;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class BillingApplication {

    public static void main(String[] args) {
        SpringApplication.run(BillingApplication.class, args);
    }
}
```

```java
package com.example.billing;

import java.security.Principal;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class BillingController {

    @GetMapping(value = "/billing", produces = "text/plain")
    public String billing(Principal principal) {
        return "Billing for " + principal.getName();
    }
}
```

The controller depends on the sign-in flow having established a principal, the identity attached to the request. It does not write headers or call session APIs. Keeping those concerns in the filter chain gives redirects and denied requests the same policy as controller responses, provided they pass through that chain.

The wrong configuration below is an alternative, not a second configuration to register. `none()` deliberately retains the old session identifier on sign-in. Disabling headers removes Spring Security’s response header writers. These two mistakes are independent; changing either one does not correct the other.

```java
package com.example.billing;

import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

public final class UnsafeBillingExample {

    public SecurityFilterChain build(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(requests -> requests.anyRequest().authenticated())
                .formLogin(login -> login.permitAll())
                .sessionManagement(sessions -> sessions
                        .sessionFixation(fixation -> fixation.none())) // Wrong: retain the old ID.
                .headers(headers -> headers.disable()) // Wrong: remove all security header writers.
                .build();
    }
}
```

**Key points**
- Use `changeSessionId()` for continuity without retaining the pre-login identifier.
- Leave the default header writers in place; add a CSP that matches what your pages actually load.
- Set response policy in the filter chain so it is not limited to successful controller calls.

## Under the Hood

At startup, Spring creates the `SecurityFilterChain` bean. `HttpSecurity.build()` assembles a `DefaultSecurityFilterChain` with a request matcher and an ordered list of servlet filters. `FilterChainProxy` holds the configured chains and, at request time, selects the first matching one. In this example a single chain covers both `/login` and `/billing`. It does not build a new chain for each request.

The session-fixation setting selects `ChangeSessionIdAuthenticationStrategy`, an implementation of `SessionAuthenticationStrategy`. This interface lets an authentication mechanism apply session rules after it has verified credentials. The header configuration builds a `HeaderWriterFilter` with a list of `HeaderWriter` implementations. Keeping a list lets Spring Security apply separate policies to a response without asking each controller to do it.

Mina submits the login form with a valid session cookie from the anonymous part of the flow. The diagram shows selected filters: the header filter wraps the response before the CSRF filter validates the request, and the form filter runs after validation. **Session manager** represents the servlet container’s request and session operations, not a Spring authentication component.

```mermaid
sequenceDiagram
    participant Browser as Browser
    participant Headers as Header filter
    participant Csrf as CSRF filter
    participant Form as Form filter
    participant Auth as Auth manager
    participant Strategy as Session authentication strategy
    participant Session as Session manager
    participant Repository as SecurityContextRepository
    participant Handler as Success handler
    participant Response as Wrapped response
    Browser->>Headers: POST /login with old cookie
    Headers->>Csrf: Pass request and wrapped response
    Csrf->>Form: Continue after CSRF validation
    Form->>Auth: Authenticate credentials
    Auth-->>Form: Return authenticated Authentication
    Form->>Strategy: Apply session authentication strategy
    Strategy->>Session: Call HttpServletRequest.changeSessionId()
    Session-->>Strategy: Return new ID with replacement cookie queued
    Strategy-->>Form: Return after rotation
    Form->>Form: Establish SecurityContext
    Form->>Repository: Save SecurityContext
    Repository->>Session: Store context as an HttpSession attribute
    Form->>Handler: Invoke authentication success handler
    Handler->>Response: Call sendRedirect
    Response->>Response: Run header writers before commit
    Response-->>Browser: Commit redirect with security headers and replacement cookie
```
1. **Browser** submits the sign-in form with its current session cookie. The server has a session to look up before any identifier is changed.
2. **Header filter** wraps the response and passes it down the chain to **Form filter**. The wrapper lets the filter write headers even if a later filter commits the response before returning.
3. **Form filter**, `UsernamePasswordAuthenticationFilter`, extracts the submitted username and password and submits an authentication request to **Auth manager**. In a typical setup `ProviderManager` delegates that request to a provider that knows how to verify those credentials.
4. **Auth manager** returns an authenticated `Authentication` on success. This object represents the verified identity and its granted authorities, not the session identifier.
5. **Form filter** invokes its session authentication strategy before publishing the successful authentication. `ChangeSessionIdAuthenticationStrategy` calls `HttpServletRequest.changeSessionId()` to ask **Session manager** to rotate the existing identifier.
6. **Session manager** returns the new identifier. It keeps the session attributes, changes the lookup key for the session, and arranges for the response to carry a replacement session cookie.
7. **Form filter** establishes the current `SecurityContext` and asks a `SecurityContextRepository` to save it. With session-backed sign-in, the repository can store the context as a session attribute through **Session manager**, now under the new identifier.
8. **Form filter** hands control to its authentication success handler. When that handler redirects, the response is committed, meaning its status and headers are being sent and can no longer be changed. The wrapper installed by **Header filter** writes the security headers before that happens.
9. **Browser** receives the redirect with security headers and the replacement cookie. It follows the redirect in a new request using that cookie, allowing the application to recover the saved authentication.

The ordering in steps 5 and 7 is the central guarantee. `AbstractAuthenticationProcessingFilter`, the superclass of the form filter, calls the session strategy after authentication succeeds and before its `successfulAuthentication` method saves the security context. If authentication fails, that success path does not run. Rotating the identifier after the redirect would be too late: the response that needs to carry the cookie could already be committed.

With embedded Tomcat and its normal in-process sessions, a `ManagerBase` maintains a concurrent map keyed by session identifier. Changing the identifier removes the old mapping and registers the same session under a fresh one. The draft lives in the session’s attributes, not in the identifier, so no draft copy is required. This map belongs to one Tomcat instance. It does not by itself make the same session available on other instances.

`SecurityContextHolderFilter` makes the saved context available to application code on a later request through `SecurityContextHolder`. For this synchronous servlet flow, the holder uses thread-local state by default: the context is associated with the thread processing the request and cleared when the request leaves that filter. The next request might run on a different thread. The session, not the previous worker thread, connects the two requests.

`HeaderWriterFilter` also covers responses that are not committed inside the downstream chain: it writes the headers as the chain unwinds if they have not already been written. The actual policies are separate writers. `XContentTypeOptionsHeaderWriter` sets `X-Content-Type-Options: nosniff` so browsers will not treat a wrongly typed script or stylesheet as an executable resource. `XFrameOptionsHeaderWriter` sends `X-Frame-Options: DENY` by default to forbid framing. `HstsHeaderWriter` normally writes only when the request is considered secure. CSP’s `frame-ancestors 'none'` agrees with `DENY`, so the two framing policies are not at odds.

### See It Yourself

Start the application with a debugger attached. In the browser’s Network panel, preserve the request log and open `/billing` in a fresh browser profile. The redirect to login gives the application an opportunity to save the original request in the session. Check that a session cookie exists before submitting the form, then compare the cookie on the login request with the `Set-Cookie` field on the successful redirect. Do not copy either value into shared logs or screenshots.

Set breakpoints in `AbstractAuthenticationProcessingFilter.doFilter`, `ChangeSessionIdAuthenticationStrategy.applySessionFixation`, and `HeaderWriterFilter.doFilterInternal`. Follow a successful sign-in from credential verification to ID rotation to redirect. Repeat with an incorrect password and check that the successful-authentication rotation does not happen. Use the Network panel for raw response headers; the browser’s console is better for explaining which CSP rule blocked a resource.

**Key points**
- Startup builds the chain, strategies, and writers; requests use those existing objects.
- The form filter rotates the identifier before it saves authenticated state.
- The response wrapper lets header writers run before a redirect commits the response.
- The session bridges requests; thread-local context serves the current request only.

## Keep It Working in Production

A production request often reaches a reverse proxy first: a server that receives the client request and relays it to the application. If the proxy terminates TLS, it handles the browser’s encrypted connection and may use plain HTTP to Tomcat. The application then needs a trustworthy way to know that the browser used HTTPS, or Spring Security’s HSTS writer can omit the header even though the public URL is secure. HSTS, short for HTTP Strict Transport Security, tells the browser to use HTTPS for future requests to the host.

```mermaid
flowchart LR
    Browser["Browser"]
    Edge["HTTPS edge"]
    Scheme["Trusted scheme"]
    App["Billing application"]
    Check["Public response"]
    Browser -->|"HTTPS request"| Edge
    Edge -->|"Replace forwarding headers"| Scheme
    Scheme -->|"Relay request"| App
    App -->|"Return policy"| Edge
    Edge -->|"Deliver headers"| Check
    Check -->|"Apply policy"| Browser
```
1. **Browser** opens an HTTPS connection to **HTTPS edge**, which handles the public TLS connection.
2. **HTTPS edge** discards forwarding headers supplied by the client and sets its own scheme information from that connection. This produces **Trusted scheme** information.
3. **Trusted scheme** information travels with the relayed request to **Billing application**. The application uses it when deciding whether the request is secure from the browser’s point of view.
4. **Billing application** returns a response, with security headers where its configuration calls for them, to **HTTPS edge**.
5. **HTTPS edge** delivers the **Public response**. This is the response to inspect; a proxy might add, remove, or duplicate headers.
6. **Browser** applies the policies in the **Public response**. In particular, it can learn HSTS from a valid HTTPS response, not from an unencrypted one.

If the edge sets the forwarded scheme and the application is reachable only from trusted infrastructure, this is a possible production `application.yml`. Enable the forwarding strategy only after establishing that trust boundary. Strip client-supplied `Forwarded` and `X-Forwarded-*` fields at the edge; configuring Boot to read them does not authenticate their source.

```yaml
server:
  forward-headers-strategy: framework
  servlet:
    session:
      tracking-modes:
        - COOKIE
      cookie:
        secure: true
        http-only: true
        same-site: lax
```

`COOKIE` restricts session tracking to cookies instead of also accepting session identifiers in rewritten URLs. `Secure` tells the browser to send the cookie only over a secure connection. `HttpOnly` prevents page scripts from reading it through the usual cookie API. `SameSite=Lax` restricts how the browser sends it on cross-site requests while still allowing ordinary top-level navigation to the site. None of these flags rotates the identifier. Keep this HTTPS configuration separate from local plain-HTTP development, where a secure cookie is not a dependable way to test browser sign-in.

A proxy can own HSTS instead of the application if that gives you one clear policy for the public host. This is useful when the proxy generates its own redirects and error pages. Avoid different HSTS settings depending on which component produced the response. Spring Security’s default HSTS policy covers subdomains; review whether those hosts support HTTPS before exposing it on a parent domain. A long policy can outlast a bad deployment because clients cache it.

A CSP needs a release process of its own. If Northstar adds an external payment component, the sample policy may block it. Do not remove all headers to fix one failed integration. Inspect the blocked directive, decide whether the dependency is required, and grant only the needed origin or capability. For a complex change, try a `Content-Security-Policy-Report-Only` policy first. It can surface violations without enforcing the candidate policy. Check real browser journeys, not just whether a header exists.

Under load, watch the requests that overlap the login response. A background request dispatched before the browser gets the replacement cookie can carry the old identifier and receive a login redirect. Another request that already resolved the session before rotation is not cancelled by `changeSessionId()`. Start authenticated data fetches after the login response completes and do not automatically repeat state-changing calls whose outcome is uncertain. An unexplained redirect from a background request is a concurrency symptom worth investigating, not a reason to accept both identifiers.

On multiple Tomcat instances, the request after sign-in can land on a node that has no session under the new identifier. The result looks like successful login followed immediately by another login page. Use deliberate session affinity or a shared session store when the application needs session-backed authentication across replicas. With a shared store, verify that the old identifier stops resolving across nodes and that the new one becomes available as expected during login and failover. Treat identifier values as credentials: correlate failures using request IDs, not raw cookies.

**Key points**
- Verify policy on the public HTTPS response, not just the application’s HTTP port.
- Trust forwarded scheme information only from a boundary that replaces untrusted input.
- Coordinate login with browser requests and validate session continuity across replicas.
- Tune individual policies rather than disabling every security header.

## What Session Fixation Protection and Security Headers Is NOT

```mermaid
flowchart LR
    Control["Two targeted controls"]
    Theft["Stolen current ID"]
    Intent["Unwanted authenticated request"]
    Escape["Untrusted page content"]
    Control -->|"Does not revoke"| Theft
    Control -->|"Does not verify intent"| Intent
    Control -->|"Does not sanitize"| Escape
```
1. **Two targeted controls** refers to identifier rotation at sign-in and browser response restrictions. Each has a specific job.
2. **Stolen current ID** is an already-valid credential. Rotation at sign-in does not revoke a replacement identifier stolen later.
3. **Unwanted authenticated request** can still carry a valid session cookie. Neither rotation nor the header policy verifies that Mina intended the state change.
4. **Untrusted page content** still needs safe rendering. A CSP may block some consequences of unsafe rendering; it does not turn untrusted input into safe HTML.

### Not Protection Against Every Session Theft

Session hijacking means using someone else’s valid session identifier to act as that person. Fixation protection closes one route to that result: continued acceptance of the pre-login identifier. It cannot protect a current identifier once that identifier has leaked through a compromised component, a log, or another disclosure. Use HTTPS, keep identifiers out of URLs and logs, set appropriate expiry, and invalidate affected sessions when you respond to a compromise.

### Not Proof That a Request Was Intended

After sign-in, the browser still sends its session cookie with eligible requests. An unwanted cross-site submission does not need to know that cookie’s value to cause trouble. Keep CSRF protection on for cookie-authenticated state changes. Also check authorization: a valid session for Mina does not entitle her to read another customer’s invoice.

### Not a Substitute for Safe Rendering

Cross-site scripting (XSS) happens when untrusted content becomes executable code in a page. Escape output for the context where you render it, such as ordinary HTML text rather than a script or URL. CSP constrains what the browser may execute or load, but an overly permissive policy can leave room for an unsafe rendering path to have an impact. `HttpOnly` likewise limits cookie reads; it does not stop code running on the page from making requests as the signed-in user.

**Key points**
- Pre-login ID rotation and post-login session revocation solve different problems.
- Keep CSRF and authorization checks even when the cookie is well protected.
- Treat CSP as an extra browser boundary, not as input handling or output escaping.

## Putting It All Together

Verify the session transition and the response policy separately. A filter-chain test is fast and can check that valid credentials change an existing identifier and preserve the draft. A browser check through the public endpoint can catch differences in cookie delivery, HTTPS detection, or header rewriting that a test without a real network cannot see.

```mermaid
flowchart LR
    Test["Filter-chain test"]
    Rotate["ID and draft assertions"]
    Browser["HTTPS browser check"]
    Public["Cookie and header assertions"]
    Ready["Release evidence"]
    Test --> Rotate
    Browser --> Public
    Rotate --> Ready
    Public --> Ready
```
1. **Filter-chain test** supplies an anonymous session and signs in through the actual login filter.
2. **ID and draft assertions** establish that the identifier changed without destroying the permitted pre-login data. They also check that the resulting session works on `/billing`.
3. **HTTPS browser check** repeats the flow over a deployed endpoint with a real browser and servlet container.
4. **Cookie and header assertions** verify that the browser sees and stores the replacement cookie and receives the intended policies from the public endpoint.
5. **Release evidence** combines both checks. The first covers application configuration; the second covers behavior across the container, proxy, and browser.

For the filter-chain test, add `spring-boot-starter-webmvc-test` and `spring-security-test` as test dependencies. MockMvc runs Spring MVC and the security filters without a listening server; `MockMvcTester` provides assertions for the response. The test posts the regular form fields and supplies a valid CSRF token through Spring Security’s test support. It checks actual sign-in behavior rather than injecting an already authenticated test user.

```java
package com.example.billing;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request
        .SecurityMockMvcRequestPostProcessors.csrf;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

@SpringBootTest(properties = {
        "spring.security.user.name=mina",
        "spring.security.user.password=test-password"
})
@AutoConfigureMockMvc
class BillingSecurityTests {

    private final MockMvcTester mvc;

    @Autowired
    BillingSecurityTests(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void signInRotatesTheIdAndKeepsTheDraft() {
        var anonymous = new MockHttpSession();
        anonymous.setAttribute("invoiceSearch", "status:overdue");
        var before = anonymous.getId(); // Capture the value before the session changes.

        var signIn = mvc.post().uri("/login")
                .session(anonymous)
                .param("username", "mina")
                .param("password", "test-password")
                .with(csrf())
                .exchange();

        assertThat(signIn).hasStatus(302);
        var authenticated = (MockHttpSession) signIn.getRequest().getSession(false);

        assertThat(authenticated).isNotNull();
        assertThat(authenticated.getId()).isNotEqualTo(before);
        assertThat(authenticated.getAttribute("invoiceSearch")).isEqualTo("status:overdue");
        assertThat(mvc.get().uri("/billing").session(authenticated))
                .hasStatusOk()
                .bodyText().isEqualTo("Billing for mina");
    }

    @Test
    void loginPageCarriesBrowserPoliciesOnSecureRequests() {
        var loginPage = mvc.get().uri("/login").secure(true).exchange();

        assertThat(loginPage).hasStatusOk();
        var response = loginPage.getResponse();
        assertThat(response.getHeader("X-Content-Type-Options")).isEqualTo("nosniff");
        assertThat(response.getHeader("X-Frame-Options")).isEqualTo("DENY");
        assertThat(response.getHeader("Content-Security-Policy"))
                .contains("frame-ancestors 'none'", "form-action 'self'");
        assertThat(response.getHeader("Strict-Transport-Security")).contains("max-age=");
    }
}
```

Capture the original identifier as a string before the form submission. `changeSessionId` can modify the original session object, so comparing two calls to `getId()` after sign-in would compare the replacement value with itself. Checking that the draft survives catches the opposite regression: switching to a fresh session when the product still promises anonymous-to-authenticated continuity.

The secure mock request tests the header writer, not TLS termination. It does not prove that Tomcat recognizes HTTPS through the proxy, that the public response includes the header, or that a browser accepts the replacement cookie. Check a real staging response for those properties. To verify that retired identifiers no longer map to the authenticated session, use an integration check against the actual container with an isolated test account; MockMvc’s explicit session object does not exercise Tomcat’s lookup map.

For a quick view of the public headers on an anonymous response, request the staging login page directly. This is a `GET`, like the browser’s navigation, and it prints the response headers without the page body.

```bash
curl --silent --show-error --dump-header - --output /dev/null \
  https://billing.staging.example.com/login
```

Inspect the status and security headers, then use the browser to verify cookie replacement during a successful login. Repeat the browser check after changing proxy rules, adding a replica, or introducing a new session store. Those changes can break the boundary without touching the Java configuration.

**Key points**
- Test identifier rotation, permitted attribute retention, and subsequent authenticated access together.
- Assert security headers on the login page as well as checking the public response.
- Use the real container and deployment path to verify cookie replacement and retirement of the old identifier.
