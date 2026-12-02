# Login with OAuth2 and OpenID Connect

On Monday, the expense portal has a password table and a support queue full of reset requests. Employees already sign in to a company identity service. The portal team wants to use that sign-in without collecting another password.

By Friday, when an employee opens `/expenses` without a portal session, the portal starts company sign-in automatically. The browser goes to the company identity service, where the employee signs in. It returns to the portal, and an employee with `expense:read` lands on the expense page they originally requested.

The team still has a question: which employee came back? OAuth 2.0 lets a client obtain permission to call a protected service. On its own, it does not define an identity assertion that the portal can accept as proof of who signed in.

OpenID Connect supplies that assertion as an **ID token**: a JWT containing claims about the sign-in and the user. In this portal, the provider signs the ID token and Spring Security verifies its signature. The portal verifies the statement, links the identity to a local employee account, and starts its own browser session. It still decides who can approve expenses.

**OpenID Connect (OIDC) is an identity protocol built on OAuth 2.0 that lets an application verify a user's sign-in with an identity provider and establish its own authenticated session.**

## The Three Things You Must Keep Separate

An **identity provider** is the service that signs in the employee and issues identity assertions. The portal is the **client**, meaning the application registered to use that service. The browser carries redirects between them, but the portal—not the browser—exchanges the sign-in result for tokens.

In the **authorization code flow**, the provider sends the browser back with a short-lived, single-use **authorization code**. The browser delivers the code to the portal's **callback**, a URL registered with the provider. The portal sends the code to the provider's **token endpoint** over a server-to-server connection. This keeps the tokens from having to travel through the browser redirect.

```mermaid
flowchart LR
    Browser["Browser"] -->|Open expenses| Portal["Expense portal"]
    Portal -->|Redirect browser| Provider["Company identity provider"]
    Provider -->|Return code via browser| Callback["Portal callback"]
    Callback -->|Exchange code| Provider
    Provider -->|Return tokens| Callback
    Callback -->|Set session cookie| Browser
```
1. **Browser** asks **Expense portal** for `/expenses`; the portal cannot yet identify the employee.
2. **Expense portal** redirects **Browser** to **Company identity provider**, where the employee signs in. The portal does not see the employee's password.
3. **Company identity provider** sends **Browser** to **Portal callback** carrying a code, not an ID token.
4. **Portal callback** exchanges that code with **Company identity provider** from the server.
5. **Company identity provider** returns tokens to **Portal callback**. The portal verifies the identity assertion and decides whether the employee has local access.
6. **Portal callback** sends **Browser** a session cookie so later portal requests do not need another code exchange.

The **ID token** is for the client. Its issuer (`iss`) identifies who issued it; its subject (`sub`) identifies the user within that issuer; its audience (`aud`) tells you which client or clients it is intended for. The portal checks the signature and claims before using the token for login.

An **access token** is for a protected service, such as the provider's UserInfo endpoint. UserInfo is an optional endpoint that returns more claims about the user. An access token may be an opaque string rather than a set of readable claims. The portal should neither treat it as an identity assertion nor forward its ID token as an access token.

A **session cookie** carries an identifier for the portal's own session. The session is server-side state that lets the portal recognize subsequent browser requests. That cookie is not a provider token. The browser can hold a cookie for the portal and another for the provider, with different lifetimes and different logout behavior.

The choice of protocol shows up in the requested **scopes**, which are names for permissions or kinds of information the client asks for. Request `openid` to ask for OIDC, and add `profile` only if useful to the application. A Spring Security feature named `oauth2Login` can handle both OAuth 2.0 login and OIDC login; the presence of `openid` is what sends this registration down the OIDC path.

**Key points**
- The authorization code goes through the browser; the portal exchanges it on the server.
- The ID token identifies the user to the client; the access token authorizes a protected service call.
- The portal session is independent of the provider's tokens and browser session.

## Build the Expense Portal

Register the portal as a web client at the provider. Give it the callback `https://expenses.example.com/login/oauth2/code/company`. Use an exact callback rather than a wildcard. The provider assigns a **client ID**, the public name for this registration, and a **client secret**, a credential the portal presents when exchanging the code. The example uses `client_secret_basic`, which sends the client credentials in the token request's HTTP Basic authorization header.

Use the `spring-boot-starter-webmvc` and `spring-boot-starter-security-oauth2-client` dependencies. A **client registration** is Spring Security's local description of a client: its provider, credentials, scopes, grant type, and redirect URI. `company` is the registration ID in this application. It is part of the portal's URLs, not the provider's client ID.

```yaml
spring:
  security:
    oauth2:
      client:
        registration:
          company:
            provider: company
            client-id: ${OIDC_CLIENT_ID}
            client-secret: ${OIDC_CLIENT_SECRET}
            client-authentication-method: client_secret_basic
            authorization-grant-type: authorization_code
            redirect-uri: "https://expenses.example.com/login/oauth2/code/company"
            scope:
              - openid
              - profile
        provider:
          company:
            issuer-uri: "https://login.example.com"
```

Replace the example hosts with the exact issuer and public portal address for your environment. The **issuer URI** names the provider that the portal trusts. Spring Boot uses it for **discovery**: retrieving provider metadata that identifies the authorization endpoint, token endpoint, and the location of the provider's public signing keys. Provision the client secret through the deployment's secret mechanism, not in the checked-in YAML.

```mermaid
flowchart TD
    Issuer["Configured issuer"] --> Metadata["Provider metadata"]
    Metadata --> Registration["Company registration"]
    Credentials["Client ID and secret"] --> Registration
    Registration --> Login["Company sign-in"]
    Login --> Policy["Local employee policy"]
    Policy -->|Employee allowed| Page["Expense page"]
    Policy -->|Employee absent| Failure["Login failure"]
```
1. **Configured issuer** selects the trusted provider from which the application requests **Provider metadata**.
2. **Provider metadata** contributes endpoint and signing-key locations to **Company registration**.
3. **Client ID and secret** identify and authenticate the portal to the provider and complete **Company registration**.
4. **Company registration** drives **Company sign-in**, including the scopes and callback address.
5. **Company sign-in** hands verified identity claims to **Local employee policy**; a provider login alone does not admit an employee.
6. **Local employee policy** allows a known employee to continue to **Expense page**.
7. **Local employee policy** sends an unknown employee to **Login failure** instead of starting an authenticated portal session.

The local employee directory below is deliberately small. An **authority** is a permission label Spring Security can test, such as `expense:read`. Key the directory by `(issuer, subject)`. The subject is not a global identifier, and an email address can change or be assigned to a different person. Provision the issuer and subject from a trusted onboarding process. The sample subject must be replaced with one that the provider actually issues to this client for your test employee.

```java
package com.example.expenses;

import java.util.Map;
import java.util.Optional;
import java.util.Set;
import org.springframework.stereotype.Component;

@Component
public class EmployeeDirectory {

    private final Map<Identity, Employee> employees = Map.of(
            new Identity("https://login.example.com", "employee-4217"),
            new Employee("E-4217", Set.of("expense:read")));

    public Optional<Employee> find(String issuer, String subject) {
        return Optional.ofNullable(employees.get(new Identity(issuer, subject)));
    }

    private record Identity(String issuer, String subject) {
    }

    public record Employee(String number, Set<String> permissions) {
    }
}
```

An `OidcUser` is Spring Security's representation of the authenticated OIDC user. Its **principal** is the identity object application code sees after login. The custom service delegates to Spring's `OidcUserService` rather than replacing the protocol work. It then looks up the verified identity and gives the resulting principal only the portal's local authorities. Passing `"sub"` to `DefaultOidcUser` makes its principal name the OIDC subject; use the separate local employee number in business records.

```java
package com.example.expenses;

import java.util.List;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.oauth2.client.oidc.userinfo.OidcUserRequest;
import org.springframework.security.oauth2.client.oidc.userinfo.OidcUserService;
import org.springframework.security.oauth2.client.userinfo.OAuth2UserService;
import org.springframework.security.oauth2.core.OAuth2AuthenticationException;
import org.springframework.security.oauth2.core.OAuth2Error;
import org.springframework.security.oauth2.core.oidc.user.DefaultOidcUser;
import org.springframework.security.oauth2.core.oidc.user.OidcUser;
import org.springframework.stereotype.Service;

@Service
public class EmployeeOidcUserService
        implements OAuth2UserService<OidcUserRequest, OidcUser> {

    private final OidcUserService delegate = new OidcUserService();
    private final EmployeeDirectory directory;

    public EmployeeOidcUserService(EmployeeDirectory directory) {
        this.directory = directory;
    }

    @Override
    public OidcUser loadUser(OidcUserRequest request) {
        OidcUser verifiedUser = delegate.loadUser(request);
        String issuer = verifiedUser.getIdToken().getIssuer().toExternalForm();
        String subject = verifiedUser.getIdToken().getSubject();

        EmployeeDirectory.Employee employee = directory.find(issuer, subject)
                .orElseThrow(() -> new OAuth2AuthenticationException(
                        new OAuth2Error("employee_not_provisioned")));

        List<SimpleGrantedAuthority> authorities = employee.permissions().stream()
                .map(SimpleGrantedAuthority::new)
                .toList();

        if (verifiedUser.getUserInfo() == null) {
            return new DefaultOidcUser(authorities, verifiedUser.getIdToken(), "sub");
        }

        return new DefaultOidcUser(
                authorities, verifiedUser.getIdToken(), verifiedUser.getUserInfo(), "sub");
    }
}
```

A `SecurityFilterChain` defines the security checks that apply to incoming requests. Enable OAuth login, attach the user service, and require the local `expense:read` authority on `/expenses`. Spring's generated login page links to `/oauth2/authorization/company`; that URL starts the flow. It is not the callback URL.

```java
package com.example.expenses;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@Configuration
public class ExpenseSecurity {

    private final EmployeeOidcUserService employeeUsers;

    public ExpenseSecurity(EmployeeOidcUserService employeeUsers) {
        this.employeeUsers = employeeUsers;
    }

    @Bean
    SecurityFilterChain expenseChain(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(requests -> requests
                .requestMatchers("/expenses").hasAuthority("expense:read")
                .anyRequest().authenticated());
        http.oauth2Login(login -> login
                .userInfoEndpoint(info -> info.oidcUserService(employeeUsers)));
        return http.build();
    }
}
```

Keep raw tokens out of controller responses. `@AuthenticationPrincipal` gives the controller the current principal instead of making business code read the session or parse a token. This controller resolves the local employee number on each request. It returns `403` if the directory no longer contains that employee, but it does not recheck every permission on every request; the filter chain still reads the authorities established at login.

```java
package com.example.expenses;

import org.springframework.http.HttpStatus;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.core.oidc.user.OidcUser;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class ExpenseController {

    private final EmployeeDirectory directory;

    public ExpenseController(EmployeeDirectory directory) {
        this.directory = directory;
    }

    @GetMapping("/expenses")
    public ExpenseView expenses(@AuthenticationPrincipal OidcUser principal) {
        String issuer = principal.getIdToken().getIssuer().toExternalForm();
        String subject = principal.getIdToken().getSubject();

        EmployeeDirectory.Employee employee = directory.find(issuer, subject)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.FORBIDDEN));

        return new ExpenseView(employee.number(), "Expense portal");
    }

    public record ExpenseView(String employeeNumber, String message) {
    }
}
```

**Key points**
- Put `openid` in the registration and register the exact public callback.
- Use `(issuer, subject)` for identity and a local directory for portal permissions.
- Attach the custom service to the OIDC user-service hook, not the plain OAuth 2.0 user-service hook.

## Under the Hood

At startup, Boot binds the registration properties and builds a `ClientRegistration` for `company`. The default `InMemoryClientRegistrationRepository` keeps registrations indexed by registration ID. Discovery happens when the registration is built, not once per request to `/expenses`. A provider metadata outage can therefore stop a cold start even if an already-running portal can still serve established sessions.

When `http.build()` assembles the chain, Spring Security installs the filters that start login and process its callback. Those filters are part of `FilterChainProxy`, which chooses the matching security chain for each servlet request. Both `/oauth2/authorization/company` and `/login/oauth2/code/company` must reach a chain that has OAuth login configured.

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as Security
    participant P as Provider
    participant O as OIDC auth
    participant H as Session
    B->>S: GET expenses
    S->>H: Save original request
    S-->>B: Redirect to /oauth2/authorization/company
    B->>S: GET /oauth2/authorization/company
    S->>H: Store authorization request
    S-->>B: Redirect to provider
    B->>P: Open authorization URL
    P-->>B: Redirect with code and state
    B->>S: GET callback
    S->>H: Load and remove pending request
    S->>O: Authenticate callback
    O->>P: Exchange code
    P-->>O: Return tokens
    O->>O: Verify ID token and load user
    O-->>S: Return authenticated OAuth2LoginAuthenticationToken
    S->>H: Save security context
    S-->>B: Redirect to saved request
```
1. **Browser** asks **Security** for `/expenses`. With no authenticated user, the request cannot pass the authorization rule.
2. **Security** saves the original request in **Session** so it knows where to send the employee after login.
3. **Security** redirects **Browser** to `/oauth2/authorization/company`, the sign-in initiation URL for the single registration.
4. **Browser** follows that redirect back to **Security** to start company sign-in.
5. **Security** stores the pending authorization request in **Session** so it can correlate the callback with this browser's attempt.
6. **Security** redirects **Browser** to the provider's authorization URL.
7. **Browser** opens that URL at **Provider**, where the employee signs in or uses an existing provider session.
8. **Provider** redirects **Browser** to the portal callback with the code and returned `state`.
9. **Browser** calls the callback at **Security**, sending the portal's session cookie along with the callback parameters.
10. **Security** loads and removes the matching pending request from **Session** so that a completed attempt is not kept for reuse.
11. **Security** hands the callback and its stored request to **OIDC auth** for authentication.
12. **OIDC auth** exchanges the code at **Provider**, presenting the portal's client credentials and callback URI.
13. **Provider** returns the tokens directly to **OIDC auth**, not to **Browser**.
14. **OIDC auth** verifies the ID token and loads the user. In the sample, that includes the local employee lookup; a UserInfo call may also occur.
15. **OIDC auth** returns an authenticated `OAuth2LoginAuthenticationToken` containing the `OidcUser` to **Security** only after those checks succeed.
16. **Security** stores the authenticated security context in **Session** so later requests can recognize the user.
17. **Security** redirects **Browser** to the saved request. The browser makes a fresh request to `/expenses`.

### The outbound redirect

`ExceptionTranslationFilter` handles the denial for an unauthenticated request. It uses the request cache to remember the destination before starting login. `HttpSessionRequestCache` stores the original request in the session. That saved destination is distinct from the pending authorization request: one says *where to go after login*; the other says *which login attempt is coming back*.

`OAuth2AuthorizationRequestRedirectFilter` handles `/oauth2/authorization/company`. `DefaultOAuth2AuthorizationRequestResolver` finds the registration and builds an `OAuth2AuthorizationRequest`. It includes the client ID, scopes, redirect URI, and `state`: an unpredictable value returned with the callback. For OIDC it also sets up a **nonce**, a one-time value that binds the ID token to this sign-in attempt. `HttpSessionOAuth2AuthorizationRequestRepository` stores the pending request in the session. The redirect ends this HTTP request. No portal thread waits while the employee signs in.

### The callback and token exchange

`OAuth2LoginAuthenticationFilter` handles `/login/oauth2/code/company`. It parses the response and uses the authorization request repository to recover the matching pending request. A missing session or mismatched `state` means the filter cannot recover it, so the attempt fails before a code exchange. A copied callback URL is not enough to sign in a different browser.

The filter submits an `OAuth2LoginAuthenticationToken` to the authentication manager. `ProviderManager` dispatches to an authentication provider. The plain `OAuth2LoginAuthenticationProvider` does not process the `openid` request; `OidcAuthorizationCodeAuthenticationProvider` handles it. That provider uses an `OAuth2AccessTokenResponseClient` to call the token endpoint. The provider at the other end checks the code, the callback URI, and the client credentials before returning tokens.

The ID token is a **JWT**, a token format that represents claims in a compact form. For this login, the OIDC authentication provider uses a `JwtDecoder` obtained from `OidcIdTokenDecoderFactory`. The decoder verifies the signature using the configured trust material; for a provider that signs with a private key, the corresponding public keys are available as a **JWK set**, a document describing the keys. Validation also checks the token's issuer, intended audience, and time claims. The OIDC provider checks the nonce against the pending request. Decoding the claim text without those checks would not establish identity.

Only then does the provider invoke the configured OIDC user service. The delegate may call UserInfo with the access token when the registration and token meet its conditions. If it does, it checks that the UserInfo subject matches the ID token subject. The sample service then looks up the local employee and replaces provider-derived authorities with local permissions.

### The session and the next request

The filter turns the successful result into an `OAuth2AuthenticationToken` for the application. It also saves an `OAuth2AuthorizedClient`, which associates the registration and principal with the access token and any refresh token returned. That token record is distinct from the `SecurityContext`, the container for the current authentication. The two have different jobs even if a deployment stores both on the same server.

Spring Security applies its session-authentication strategy on success, including session-fixation protection under the default configuration: the session ID changes so a pre-login ID cannot simply be reused as the authenticated one. The security context is saved for later requests, and the success handler redirects to the saved destination. A subsequent request loads the context using the portal session rather than replaying the code exchange.

In this servlet application, the callback's token exchange and any UserInfo call are synchronous work on the request-handling thread. A slow token endpoint can hold many callback threads at once, even when ordinary requests for employees with established sessions need no provider call. That difference is why callback latency deserves a separate measurement.

### See It Yourself

Start on one replica and use the browser's network panel with request history preserved. Put a breakpoint in `OAuth2AuthorizationRequestRedirectFilter.doFilterInternal`, another in `OAuth2LoginAuthenticationFilter.attemptAuthentication`, and a third in `OidcAuthorizationCodeAuthenticationProvider.authenticate`. Open `/expenses` in an unauthenticated browser and follow the redirects. Watch the portal's requests finish before the provider sends the browser back to the callback. On the callback, step through the provider call, then stop in `EmployeeOidcUserService.loadUser`. Reload `/expenses`: the breakpoint in `OAuth2AuthorizationRequestRedirectFilter.doFilterInternal` can still fire, but the filter should pass the request through without starting sign-in. Neither the callback filter's `attemptAuthentication` breakpoint nor the OIDC provider's `authenticate` breakpoint should fire. Do not export network captures containing cookies, codes, or tokens.

**Key points**
- Startup builds the registration; each sign-in builds a separate pending authorization request.
- The callback checks `state`, exchanges the code, and validates the ID token and nonce before local admission.
- The original destination, pending request, authorized client, and security context serve different purposes.
- A slow provider consumes callback threads, not threads waiting for employees to type passwords.

## Where Login Fails in Production

Consider two replicas, `Portal A` and `Portal B`, each using its own in-memory servlet sessions. Portal A starts a login. The callback lands on Portal B. The browser sends the same session cookie, but Portal B has no pending authorization request under that ID. Both replicas can be healthy and the provider can be up while login repeatedly fails.

```mermaid
flowchart TD
    Start["Portal A starts login"] --> Callback["Callback reaches Portal B"]
    Callback --> Lookup["Can Portal B read pending request?"]
    Lookup -->|No| Failure["Reject callback"]
    Lookup -->|Yes| Exchange["Exchange code"]
    Exchange --> Wait["Callback thread waits"]
    Wait -->|Exchange fails| Failure
    Wait -->|Exchange succeeds| Verify["Validate ID token and apply employee policy"]
    Verify -->|Checks pass| Admit["Admit employee"]
    Verify -->|Checks fail| Failure
```
1. **Portal A starts login** and saves the pending request before redirecting the browser.
2. **Callback reaches Portal B** because the next request can go to a different replica.
3. **Can Portal B read pending request?** checks whether Portal B can recover the pending attempt associated with the browser session and returned `state`.
4. **Reject callback** is the safe outcome if the request is absent. Do not disable correlation to make the callback succeed.
5. **Exchange code** happens only when the pending request is available and matches.
6. **Callback thread waits** for the token exchange. A slow provider extends that wait; enough concurrent callbacks can leave too few threads for other routes.
7. A failed exchange rejects the callback. After a successful exchange, Spring Security validates the ID token and runs the local employee policy. The employee is admitted only if those checks pass.

### Keep the callback tied to the browser

Use a shared session store across replicas if login and application sessions must survive a replica change. Session affinity, which routes a browser back to the same replica, can be a simpler starting point, but it does not preserve an in-flight login when that replica dies. With shared sessions, include the store in your availability and latency budget. Verify separately where authorized-client tokens are stored if the application needs one replica to use an access token obtained by another.

Keep the session cookie `Secure` and `HttpOnly`. `Secure` restricts it to HTTPS; `HttpOnly` keeps ordinary browser scripts from reading it. `SameSite` controls when the browser sends it on a cross-site request. For the top-level GET callback in this example, `Lax` allows the browser to return the cookie; `Strict` can prevent it on a callback from a different site. The two sample hosts share a site, so exercise the test with a genuinely cross-site provider before relying on it. A provider using a cross-site form POST callback needs a separate cookie and request-security review.

```yaml
server:
  servlet:
    session:
      cookie:
        secure: true
        http-only: true
        same-site: lax
```

Merge this with the earlier `application.yml` for the HTTPS deployment. A plain HTTP local setup is not an equivalent cookie test. At the edge, route the public callback to the OAuth-enabled chain and preserve its path. A fixed public redirect URI avoids deriving that address from arbitrary request headers. If you instead use a `{baseUrl}` template, accept forwarded host and scheme information only through a proxy you control that strips untrusted incoming values.

Two simultaneous sign-in attempts from the same browser session can also interfere. The default session authorization-request repository keeps one pending request per session. A second tab can replace the first attempt. Test that the older callback fails safely and that opening a fresh sign-in path recovers.

### Give the provider a failure budget

Time the code exchange and UserInfo separately. Set bounded connection and response timeouts on the HTTP clients used for those calls. Review discovery and signing-key retrieval too: cold starts and key rotation can require network access that normal warm requests do not. Stagger rollouts so a provider outage does not force all replicas to rediscover metadata at once.

Do not blindly retry a code exchange. If the response was lost after the provider accepted the code, the next attempt can fail because the code was already consumed. Offer a fresh sign-in instead. Distinguish missing pending state, provider rejection, token validation failure, and unknown employee in metrics and restricted logs. Use an operation or outcome label, not a subject, code, token, cookie, or full callback URL.

### Decide when local access expires

The portal's permission labels in this example are a snapshot from login. If you remove `expense:read` in the directory, the existing session can still contain that authority. Short sessions reduce the stale-access window but increase provider traffic. For an operation such as approving a reimbursement, check current local permission at the operation or invalidate sessions when access changes. Logging in again is not a substitute for that decision.

**Key points**
- Every callback-handling replica must be able to read the pending authorization request.
- Test the real public callback, proxy path, and browser cookie behavior together.
- Bound provider calls and recover ambiguous code exchanges with a new sign-in.
- Set an explicit policy for when permission changes take effect.

## What OAuth2 Login Is NOT

```mermaid
flowchart TD
    Login["OIDC login"] --> Identity["Verified provider identity"]
    Identity --> Policy["Local access decision"]
    Policy -->|Admit| Portal["Authenticated portal session"]
    Policy -->|Deny| Refusal["Sign-in fails without saving authentication"]
    Portal -->|Portal logout| Cleared["Portal session cleared"]
    Provider["Provider session"] -->|May still exist| Next["Next provider sign-in"]
```
1. **OIDC login** produces a **Verified provider identity** after token validation. It does not produce a local approval permission.
2. **Verified provider identity** is the input to **Local access decision**, which uses portal rules.
3. **Admit** saves the authenticated security context in the portal session for an employee allowed to enter.
4. **Deny** fails the sign-in without saving an authenticated security context for that attempt. The anonymous session may still exist.
5. **Portal logout** leads to **Portal session cleared**; the old portal session no longer authenticates requests.
6. **Provider session** can still exist and be used during **Next provider sign-in**, even though the portal session was cleared.

### Not an Email-Based Employee Directory

An email claim is useful for display or contact. It is a poor account key. Even `email_verified` says something about verification by the provider, not that the address is permanently assigned to the same employee or that the employee can enter this portal.

```java
package com.example.expenses;

import java.util.Map;
import java.util.Optional;
import org.springframework.security.oauth2.core.oidc.user.OidcUser;

public class EmailBasedEmployeeLookup {

    private final Map<String, String> employeeNumbersByEmail;

    public EmailBasedEmployeeLookup(Map<String, String> employeeNumbersByEmail) {
        this.employeeNumbersByEmail = Map.copyOf(employeeNumbersByEmail);
    }

    public Optional<String> findEmployeeNumber(OidcUser user) {
        String email = user.getEmail();
        // Wrong: a reassigned address can inherit someone else's account.
        return email == null
                ? Optional.empty()
                : Optional.ofNullable(employeeNumbersByEmail.get(email));
    }
}
```

The right boundary is the directory lookup already used by `EmployeeOidcUserService`. The input is a verified identity, not an email in a header, form field, or unverified token. If a move to a new provider or client registration changes a user's subject, handle it as an explicit account-linking migration. Do not fall back to email matching.

### Not Permission to Call an API

A successful portal login does not give a caller permission to send the ID token to an expense API. The API is a separate recipient. If it accepts bearer tokens, meaning tokens presented by whoever possesses them, it must validate an access token intended for that API. The provider's UserInfo access token is not automatically intended for your API either. If the portal only needs to render its own expense pages, a portal session is enough; there is no reason to invent a bearer-token interface for those pages.

### Not Provider Logout

Spring Security's local logout clears the portal authentication and invalidates the local session with its default logout behavior. It does not by itself clear the provider's session cookie or revoke issued tokens. If company policy requires ending the provider session too, treat it as a separate integration. `OidcClientInitiatedLogoutSuccessHandler` supports provider logout when the provider advertises the corresponding endpoint. Decide whether you really want that: ending a shared provider session can change the employee's experience in other applications.

**Key points**
- Verified email is not a durable account key; use the trusted issuer and subject.
- An ID token verifies sign-in to its client; it is not an API credential.
- Portal logout, provider logout, and token revocation are separate operations.

## Putting It All Together

Treat this as two integrations. The provider integration proves who signed in. The portal integration decides whether that identity belongs to a provisioned employee and what the employee may do. Test them separately so a failure tells you which contract broke.

```mermaid
flowchart LR
    Route["Test route policy"] --> Redirect["Test provider redirect"]
    Redirect --> Callback["Test callback failures"]
    Callback --> Replicas["Test across replicas"]
    Replicas --> Session["Test permission change and logout"]
```
1. **Test route policy** with authenticated users who have and lack `expense:read`; this separates route authorization from provider behavior.
2. **Test provider redirect** against a test registration. Confirm that the start URL uses the expected provider and exact callback URI and asks for `openid`.
3. **Test callback failures** with missing browser state, an unprovisioned subject, and a provider that rejects the exchange. None should create an authenticated portal session.
4. **Test across replicas** by starting on one replica and deliberately returning to another. The deployment must recover the pending request or fail safely.
5. **Test permission change and logout** in a real browser. Observe whether changed permission takes effect within your policy and distinguish loss of the portal session from loss of the provider session.

For this MVC slice, use `spring-boot-starter-webmvc-test` and `spring-boot-starter-security-test`. The security test starter supplies Boot's test integration and brings in `spring-security-test` for `oidcLogin()`. The test supplies an authenticated OIDC principal, not an ID token received over HTTP. This is the wrong place to assert that the provider signature or nonce was verified; no code exchange happens here. `MockMvcTester` exposes the route result so you can assert the access decision directly.

```java
package com.example.expenses;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.springframework.security.test.web.servlet.request
        .SecurityMockMvcRequestPostProcessors.oidcLogin;

@WebMvcTest(ExpenseController.class)
@Import(EmployeeDirectory.class)
class ExpenseRouteTest {

    private final MockMvcTester mvc;

    @Autowired
    ExpenseRouteTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void provisionedEmployeeCanReadExpenses() {
        org.assertj.core.api.Assertions.assertThat(mvc.get().uri("/expenses")
                .with(oidcLogin().idToken(token -> token
                        .issuer("https://login.example.com")
                        .subject("employee-4217"))))
                .hasStatusOk();
    }
}
```

The slice above exercises principal-to-employee lookup, not `ExpenseSecurity`'s custom authority rule: it does not import that chain. The slice still loads Boot's OAuth2 client auto-configuration. Because `application.yml` sets `issuer-uri`, give this test (and any route-policy test) a test client registration with explicit endpoints, or a test `ClientRegistrationRepository`, so context startup does not need discovery. For route-policy coverage, also load the application chain. With that chain active, supply `new SimpleGrantedAuthority("expense:read")` through `oidcLogin().authorities(...)` for the allowed case and a different authority for the `403` case. Keep a separate browser test against a test provider for the actual redirects, signature, callback, and cookies.

Before shipping, run one exercise that resembles a bad morning: create several simultaneous sign-ins while slowing the provider's token endpoint in a test environment. Look at callback latency and request-thread use, then confirm that existing sessions still reach `/expenses`. If a dependency outage can make an otherwise healthy portal unavailable to signed-in employees, address the timeout and capacity limits before adding another identity provider.

**Key points**
- Use a route test for authorization and a real provider flow for protocol checks.
- Exercise missing state, cross-replica callbacks, and unknown employees before shipping.
- Review identity proof, local permissions, and session lifetime as separate decisions.
