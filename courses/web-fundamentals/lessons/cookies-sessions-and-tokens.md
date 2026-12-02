# Cookies, Sessions and Tokens

On Monday, Mira signs in to a Java order portal and opens `/api/orders`. The page works. On Tuesday, the team adds a second application instance. Now refreshing the page sometimes sends Mira back to sign-in. Both instances are healthy. Only one remembers her.

The browser has been returning a cookie, a named value it stores on instructions from a server. In this case, the value is an identifier for a session: a record the application keeps between requests. The browser sends the same identifier to both instances, but the record lives in the memory of the one that handled sign-in.

At the same time, a shipping worker needs to call an orders API. It doesn’t have a browser to manage cookies. It can instead send a bearer token, a credential the API accepts from whoever presents it, provided it passes verification. That solves a different problem; it doesn’t repair Mira’s missing session.

The team gives the portal a session store both instances can reach and gives the worker an access token meant for the shipping API. The portal can invalidate its session when Mira signs out. The API can verify the worker’s token without looking up a portal session. Each path now has an explicit answer to “Who remembers this caller?”

**A cookie is browser-managed storage and transport for a named value, a session is server-side state associated with an identifier, and a token is a credential a caller presents as evidence of identity or permission.**

## Start With the Credential

HTTP does not carry a signed-in identity from one request to the next. On each protected request, the application needs evidence of who is calling. Authentication establishes that identity. Authorization decides what the authenticated caller can do. Recognizing Mira does not tell the portal whether she can read someone else’s order.

For the portal, the credential sent with each request is the session ID. The server sends it in a `Set-Cookie` response header. On a later request that matches the cookie’s rules, the browser returns it in a `Cookie` request header. The ID is opaque: the browser cannot read a username or a role out of it. The server must look up the record.

For the worker, the credential travels in the `Authorization` request header. An access token represents authority to call an API. It, too, can be opaque, in which case the API needs a trusted lookup to learn what it represents. Or it can be a signed JSON Web Token (JWT), a compact document whose fields, called claims, the API can read and whose signature it can verify. The JWT format does not dictate how the token travels.

```mermaid
flowchart LR
    B["Browser"] -->|Cookie| P["Portal"]
    P -->|Session ID| S["Session store"]
    W["Shipping worker"] -->|Bearer token| A["Shipping API"]
    A -->|Key and claim checks| V["Token verifier"]
```

1. The **Browser** attaches the matching cookie to a request to the **Portal**. It does not send the session record.
2. The **Portal** uses the **Session ID** to find that record in the **Session store**. A missing or expired record cannot establish an identity.
3. The **Shipping worker** puts a **Bearer token** in the header of its request to the **Shipping API**. It does not need a portal cookie.
4. The **Shipping API** calls the **Token verifier** to check the signature with a trusted key and apply its rules for claims. An accepted token still needs permission for the requested operation.

Here is the portal’s exchange after a successful sign-in. These are selected headers; the ID is a placeholder, not a credential to reuse.

```http
Set-Cookie: JSESSIONID=<session-id>; Path=/; Secure; HttpOnly; SameSite=Lax
```

```http
GET /api/orders HTTP/1.1
Host: portal.example.com
Cookie: JSESSIONID=<session-id>
```

The attributes are instructions to the browser, not fields it echoes back. `Secure` restricts transmission to secure connections. `HttpOnly` keeps ordinary page scripts from reading the cookie through browser cookie APIs. `SameSite=Lax` limits when the cookie accompanies requests initiated from a different site, while still allowing normal top-level navigation to the portal by a safe method such as `GET`. `Path=/` makes the cookie eligible throughout the portal, and omitting `Domain` restricts it to the host that set it. None of those attributes makes the ID safe to log.

The worker sends a different header:

```http
GET /api/shipments HTTP/1.1
Host: shipping-api.example.com
Authorization: Bearer <access-token>
```

Both credentials are sensitive. An attacker who obtains a usable session ID or bearer token generally does not need to know the caller’s password. The architectural choice is not whether the credential matters. It is where the server gets the information needed to accept it and how quickly it can stop accepting it.

**Key points**
- `Set-Cookie` instructs the browser; `Cookie` carries matching values back.
- A session ID points to server-side state; a signed JWT carries claims the API must verify.
- Authentication identifies the caller; authorization decides what the caller may do.

## Build Both Paths in Spring

Use one Spring Boot application to compare the paths. Add `spring-boot-starter-webmvc`, `spring-boot-starter-security`, and `spring-boot-starter-security-oauth2-resource-server`. A resource server is an API that accepts access tokens issued by another service. You do not need to build an issuer for this example.

The portal will use form login. The shipping endpoint will accept a JWT only through the bearer header. Spring Security groups its request filters into a `SecurityFilterChain`. A filter can inspect a request or respond before a controller runs. The first matching security chain handles the request, so put the narrow shipping matcher ahead of the portal fallback.

```mermaid
flowchart TD
    R["Incoming request"] --> M{"Matches /api/shipments"}
    M -->|Yes| A["Shipping chain"]
    M -->|No| P["Portal chain"]
    A --> S["Require shipments.read"]
    P --> U["Require signed-in user for orders"]
```

1. Every **Incoming request** reaches the security chain selection before the controller.
2. **Matches /api/shipments** is the first chain’s request condition. A match selects the **Shipping chain**, which accepts bearer authentication for this endpoint.
3. The **Shipping chain** proceeds to **Require shipments.read**. A valid token without that permission receives `403 Forbidden`.
4. If the matcher does not apply, the **Portal chain** takes over. **Require signed-in user for orders** protects `/api/orders`; the same chain also supplies the sign-in page.

Save each public type in its own file under `com.example.credentials`. The configuration class wires both chains:

```java
package com.example.credentials;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
@EnableWebSecurity
public class CredentialSecurity {

    @Bean
    @Order(1)
    SecurityFilterChain shippingChain(HttpSecurity http) throws Exception {
        return http
                .securityMatcher("/api/shipments")
                .sessionManagement(sessions ->
                        sessions.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .csrf(AbstractHttpConfigurer::disable) // This chain accepts no cookie auth.
                .authorizeHttpRequests(requests ->
                        requests.anyRequest().hasAuthority("SCOPE_shipments.read"))
                .oauth2ResourceServer(resourceServer ->
                        resourceServer.jwt(Customizer.withDefaults()))
                .build();
    }

    @Bean
    @Order(2)
    SecurityFilterChain portalChain(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(requests -> requests
                        .requestMatchers("/api/orders").authenticated()
                        .anyRequest().denyAll())
                .formLogin(login -> login
                        .defaultSuccessUrl("/api/orders")
                        .permitAll())
                .build();
    }
}
```

`STATELESS` tells Spring Security not to create or use an HTTP session to obtain the security context for the shipping chain. It does not stop unrelated application code from calling `request.getSession()`. The shipping chain can disable cross-site request forgery protection because it accepts no cookie-based authentication and requires a bearer header explicitly supplied by the client. Cross-site request forgery, or CSRF, is when an attacker causes a victim’s browser to send an unwanted request with credentials the browser attaches automatically. The portal leaves CSRF protection enabled.

Here is an entry point and a pair of endpoints. The orders endpoint deliberately returns a caller name rather than order data; adding data would also require checking that the caller can see each order.

```java
package com.example.credentials;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CredentialsApplication {

    public static void main(String[] args) {
        SpringApplication.run(CredentialsApplication.class, args);
    }
}
```

```java
package com.example.credentials;

import java.security.Principal;
import java.util.Map;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class CredentialEndpoints {

    @GetMapping("/api/orders")
    Map<String, String> orders(Principal principal) {
        return Map.of("signedInAs", principal.getName());
    }

    @GetMapping("/api/shipments")
    Map<String, String> shipments(Principal principal) {
        return Map.of("tokenSubject", principal.getName());
    }
}
```

Spring Security’s default JWT conversion uses the subject claim as the authentication name and maps token scopes to authorities with the prefix `SCOPE_`. A scope is a named permission granted to a token. The example expects `shipments.read`, not a role inferred from the subject.

In `application.yml`, configure the cookie and pin the expected issuer and audience. The issuer identifies the authority that issued the token. The audience identifies the API the token is intended for.

```yaml
server:
  servlet:
    session:
      timeout: 20m
      cookie:
        http-only: true
        secure: true
        same-site: lax
spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: "${ORDERS_ISSUER_URI}"
          audiences:
            - "shipping-api"
```

Set `ORDERS_ISSUER_URI` to your issuer’s exact URL. The issuer must publish metadata and signing keys for this configuration, and the worker needs a token for `shipping-api` with the `shipments.read` scope. Serve the portal over HTTPS, including when testing the cookie settings; otherwise a missing cookie can look like a session failure. Define an explicit `UserDetailsService` bean for portal login. For local testing, use an `InMemoryUserDetailsManager` with a test user and a password encoded by a `PasswordEncoder`; the resource-server configuration causes Boot’s generated-user auto-configuration to back off. Use a production user store for deployment.

**Key points**
- Put narrow security chains before broad ones; the first match wins.
- Require an intended audience and operation-specific permission, not merely a valid signature.
- Keep CSRF protection on the cookie-authenticated path.

## Under the Hood

At startup, Boot registers Spring Security’s servlet filter through `DelegatingFilterProxy`, which delegates to the filter bean named `springSecurityFilterChain`. That bean is a `FilterChainProxy`. It holds the ordered `SecurityFilterChain` instances built from your `HttpSecurity` settings. Each chain pairs a request matcher with an ordered list of filters. A request selects from those prebuilt lists; it does not rebuild the Java configuration.

On the session path, the servlet container also has machinery to manage `HttpSession`, the Jakarta Servlet interface for state associated with a client across requests. In the default embedded Tomcat setup, its session manager keeps active sessions in a map keyed by ID. The session contains named attributes. Spring Security uses one of them to keep a `SecurityContext`, the holder for the authenticated caller and their authorities.

```mermaid
sequenceDiagram
    participant B as Browser
    participant T as Tomcat
    participant F as Security
    participant S as Session
    participant C as Controller
    B->>T: POST login form
    T->>F: Run portal chain
    F->>T: Rotate existing session ID
    F->>S: Save security context
    T-->>B: Redirect and session cookie
    B->>T: GET orders with cookie
    T->>F: Run portal chain
    F->>T: Request current session
    T->>S: Look up session ID
    S-->>F: Supply stored context
    F->>C: Invoke with principal
    C-->>B: Return orders response
```

1. **Browser** sends **POST login form** to **Tomcat** with credentials and the CSRF token from the form. The diagram starts after the sign-in page has been loaded; the default form can already have created a session for CSRF.
2. **Tomcat** passes the request to **Security** to **Run portal chain**. `CsrfFilter` checks the form’s CSRF token. `UsernamePasswordAuthenticationFilter` extracts the username and password and submits them to the authentication manager. With a username/password user store, `DaoAuthenticationProvider` loads the user and checks the password with a `PasswordEncoder`.
3. After successful authentication, **Security** asks **Tomcat** to **Rotate existing session ID** using the servlet session ID change mechanism. This prevents session fixation, where someone who knows a pre-login ID tries to reuse it after the victim signs in.
4. **Security** performs **Save security context** in **Session** through `HttpSessionSecurityContextRepository`. It stores the context under the `SPRING_SECURITY_CONTEXT` attribute. If no session exists and one is needed, the repository can cause one to be created.
5. **Tomcat** sends **Redirect and session cookie** to **Browser**. The redirect comes from the authentication success handling, and the cookie carries the current session ID.
6. **Browser** follows with **GET orders with cookie**. This is a new request; it does not depend on reusing a connection or a thread.
7. **Tomcat** again asks **Security** to **Run portal chain**. `SecurityContextHolderFilter` makes the repository’s deferred context available for this request. Deferred means the repository does not need to load the context until something asks for it.
8. When authorization needs the caller, **Security** performs **Request current session** through the servlet request. A lookup for an existing session does not need to create one.
9. **Tomcat** uses the presented cookie value to **Look up session ID** in **Session**, its local collection of active sessions in this setup. If there is no live entry, the cookie alone supplies no identity.
10. On a match, **Session** can **Supply stored context** to **Security**. The repository reads the named attribute; the cookie itself contains no password or authority list.
11. **Security** allows the request to **Invoke with principal** in **Controller** after the authorization check. Spring MVC resolves the `Principal` argument from the authenticated request.
12. **Controller** produces the orders result, and the stack sends **Return orders response** to **Browser**. On unwinding, Spring Security clears the thread’s context so that the next request on the same thread cannot inherit it.

For these synchronous endpoints, Tomcat runs the filter chain and controller on a request-handling thread. `SecurityContextHolder` uses a thread-local strategy by default: each thread has its own current context. That is a place to access the context *during* the request, not the thing that remembers Mira between requests. Another thread handling her next request can reconstruct the identity from the session. Conversely, handing work to an arbitrary executor does not automatically hand it the caller’s identity.

The shipping chain has a different source for that same request-local context.

```mermaid
sequenceDiagram
    participant W as Worker
    participant F as Security
    participant D as Decoder
    participant C as Controller
    W->>F: GET with bearer header
    F->>D: Decode and validate JWT
    D-->>F: Return validated Jwt
    F->>F: Convert Jwt and set request authentication
    F->>F: Check SCOPE_shipments.read authority
    F->>C: Continue servlet chain to MVC
    C-->>F: Return through servlet chain
    F-->>W: Return shipping response via container
```

1. **Worker** sends **GET with bearer header** to **Security**. `FilterChainProxy` selects the shipping chain, where `BearerTokenAuthenticationFilter` extracts the token from the header and submits it for authentication.
2. **Security** uses `JwtAuthenticationProvider` to **Decode and validate JWT** through the **Decoder**, the configured `JwtDecoder`. The decoder verifies the signature using issuer signing keys and applies claim validators, including time checks and the configured issuer and audience.
3. The **Decoder** returns a validated `Jwt`. The provider converts it into an authentication object, and the bearer filter puts that authentication into the current security context. A failed decode or validation stops the request instead of supplying an identity.
4. **Security** uses `AuthorizationFilter` to check `SCOPE_shipments.read`, as produced by the default scope conversion.
5. If the check passes, **Security** can **Continue servlet chain to MVC**, where the **Controller** receives the token subject as its principal. A missing or invalid credential produces `401 Unauthorized`; a valid credential without the authority produces `403 Forbidden`.
6. **Controller** returns its result to **Security** (**Return through servlet chain**), and the container sends **Return shipping response via container** to **Worker**. Security clears the request’s context on exit. The next request must carry another acceptable credential; no portal session was loaded or saved.

The key distinction is what gets reused. The session path reuses a stored authentication result. The JWT path verifies a credential on every request. A decoder can reuse cached public signing keys; that is not a cache of authenticated callers. A key fetch on an empty cache or during rotation can make the token path dependent on the issuer even though ordinary verification with a cached key is local.

### See It Yourself

Temporarily add this to `application.yml` in a development environment:

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
```

Sign in at `/login` and inspect the request and response in the browser’s Network panel. Look for the session cookie on the redirect and the matching cookie on the subsequent orders request. Set a breakpoint in `HttpSessionSecurityContextRepository.saveContext` to watch sign-in store the context. Set one in `JwtAuthenticationProvider.authenticate` for the shipping request. The filter trace and the breakpoints let you distinguish a matcher problem from an authentication problem without dumping headers into logs.

**Key points**
- Spring builds the filter chains at startup and selects one per request.
- A session request reloads stored state; a bearer request verifies the token and rebuilds the caller context.
- The request thread’s security context is cleared and is not a session store.

## Design for Expiry, Load and Failure

Session expiry and token expiry answer different questions. A session idle timeout measures how long the record may go unused; the configured `20m` does not force an active user to sign in again every 20 minutes. If you need a maximum sign-in age, enforce it separately. A JWT’s `exp` claim sets an expiry time rather than an idle period. For your issuer’s token profile, require an expiry and set a lifetime that matches how long you can tolerate a credential remaining usable after loss or a permission change.

```mermaid
flowchart TD
    R["Protected request"] --> C{"Which security chain matches?"}
    C -->|Portal orders| S{"Authenticated context in live session?"}
    C -->|Shipping API| T{"Valid bearer JWT and claims?"}
    S -->|Yes| A["Check permission"]
    T -->|Yes| A
    S -->|No| N["Require authentication"]
    T -->|No| N
```

1. A **Protected request** arrives. The first matching security chain determines which authentication check the application performs.
2. For **Portal orders**, the cookie must identify a live session containing an authenticated security context; a live session used only for CSRF does not sign the caller in.
3. For the **Shipping API**, the verifier checks the bearer JWT’s signature and applicable rules, such as intended issuer, audience, and expiry.
4. A **Yes** from either check goes to **Check permission**. Establishing authentication does not grant arbitrary access.
5. A **No** from either check goes to **Require authentication**. The portal can redirect to login; the bearer API answers with an authentication failure.

### Don’t turn a read request into a write

Suppose the portal adds a sign-out action. The following alternative controller is wrong. It changes session state from `GET`, a method intended for reading. A link on another site can cause a top-level navigation that still carries a `SameSite=Lax` cookie. Automated clients can also follow links without a person intending the action.

```java
package com.example.credentials;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpSession;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class UnsafeLogoutEndpoint {

    @GetMapping("/api/sign-out")
    void signOut(HttpServletRequest request) {
        HttpSession session = request.getSession(false);
        if (session != null) {
            session.invalidate(); // Wrong: a GET changes authentication state.
        }
    }
}
```

Do not register that controller in the example application. Use Spring Security’s built-in logout handling instead. With the portal chain’s CSRF protection enabled, the default logout action takes a `POST` with a valid CSRF token. For a server-rendered form, fill `<csrf-token>` from the current request’s CSRF token; do not send the placeholder literally. This is the relevant part of the form submission on the wire:

```http
POST /logout HTTP/1.1
Host: portal.example.com
Cookie: JSESSIONID=<session-id>
Content-Type: application/x-www-form-urlencoded

_csrf=<csrf-token>
```

The browser sends the session cookie automatically, but a cross-site page should not be able to read the form token and supply the matching value. Spring Security checks it before logout runs. The built-in logout handling invalidates the session and clears the security context. Deleting a cookie alone would not invalidate a stolen copy of the ID if the server still accepted it.

### Decide what happens when state is unavailable

With only Tomcat’s local sessions, two instances have two independent maps. Routing a caller to the same instance, often called session affinity, can hide the problem until a deployment, restart, or instance loss. A shared session store makes the record visible from either instance. For example, Spring Session can back `HttpSession` with Redis instead of Tomcat’s process-local map. You gain continuity across instances at the cost of a network dependency on the request path.

Keep session attributes small. A large object graph in a local session consumes heap for every active caller; in a shared store it also costs serialization and network traffic. Concurrent requests can touch the same session. The presence of an `HttpSession` does not make a read-modify-write sequence on one of its attributes atomic. Put inventory updates, balances, and other correctness-critical state in the database, where you can apply appropriate transaction and concurrency controls.

At peak traffic, slow shared-store calls can tie up servlet request threads. Measure lookup latency and failures separately from normal session misses. Treat a missing record as unauthenticated; don’t turn a known store outage into a wave of redirects that asks healthy users to sign in again. Fail closed on identity, and make the dependency failure visible in your availability signals. A JWT path has a different pressure point: signature verification costs work per request, and an unavailable signing-key endpoint can matter when a needed key is not cached. Test both a warm verifier and key rotation.

Finally, choose how permission changes take effect. Invalidating a shared session can stop later requests using that ID, but it does not cancel requests already authorized. A signed access token verified locally can stay valid until expiry even if the worker is disabled. When that window is unacceptable, use a design with a revocation check, such as an opaque token checked against the issuer, and budget for the extra request-path dependency. Keep raw cookies and bearer headers out of logs, traces, and support exports in either design.

**Key points**
- Cookie lifetime, session idle timeout, and token expiry are separate controls.
- Use CSRF-protected writes for browser actions that change state.
- A shared session store trades instance-local failure for a network dependency.
- Decide how long revoked access may remain usable before choosing local token verification.

## What These Credentials Are NOT

### A cookie is not a session

A cookie is a transport and storage mechanism. It can carry a preference, a session ID, or even a JWT. If you put a JWT in a cookie and build a server that accepts it from there, the browser can send it automatically. You must consider CSRF even if the server has no session store. The shipping chain in this lesson does not read tokens from cookies.

### A signature is not encryption

A signed JWT protects the integrity of its claims. An ordinary signed JWT uses an encoding that makes the claims readable without the signing key. Do not put passwords or confidential order details in it. HTTPS protects it in transit; it does not hide it from a client, an application component, or a log that already has the token.

### An authenticated identity is not permission to read an object

A token with `shipments.read` may authorize calling the endpoint without authorizing every shipment. If the worker serves one warehouse, use trusted application data to verify that the requested shipment belongs to that warehouse. The equivalent portal check is whether Mira may see the specific order she asked for.

```mermaid
flowchart LR
    B["Cookie or header"] --> C["Credential"]
    C --> V["Verified identity"]
    V --> P["Operation permission"]
    P --> O["Object permission"]
```

1. **Cookie or header** identifies where the server reads the **Credential**. The location affects delivery behavior, not whether the value is trusted.
2. The **Credential** must pass the appropriate lookup or verification to produce a **Verified identity**. Reading the value is not that check.
3. The **Verified identity** must satisfy **Operation permission**, such as the authority to read shipments.
4. **Operation permission** is followed by **Object permission** when a specific record is requested. The operation check does not answer who owns that record.

**Key points**
- Cookie transport does not imply server-side sessions.
- JWT signatures protect integrity, not confidentiality.
- Check access to the particular order or shipment, not just access to the endpoint.

## Putting It All Together

For the portal, start with a session cookie and a server-side session. It fits a browser that can manage the cookie and a product that needs sign-out to take effect on later requests. Once two instances serve the portal, choose a shared store if users must remain signed in through instance changes, then test what happens when that store is slow or unavailable. Do not replace the session with a JWT only to avoid investigating a routing or storage problem.

For the worker, start with an issuer-provided access token sent in the bearer header. Give the token an audience specific to the API and only the scope the worker needs. Choose local JWT verification if bounded revocation delay is acceptable. Choose a lookup when the system must consult current token state. Neither option removes the need for record-level authorization.

```mermaid
flowchart TD
    C{"Which caller"}
    C -->|Browser user| P["Portal session"]
    C -->|Shipping worker| T["API access token"]
    P --> S["Test instance switch and logout"]
    T --> V["Test expiry and wrong audience"]
    S --> A["Check resource ownership"]
    V --> A
```

1. **Which caller** is the first decision. Design for how the caller supplies a credential and how you need to revoke it.
2. **Browser user** selects **Portal session**. The browser returns a cookie and the portal holds the authentication record.
3. **Shipping worker** selects **API access token**. The worker sends the credential explicitly and the API checks it before treating it as an identity.
4. **Portal session** leads to **Test instance switch and logout**. Send the same browser session to both instances, then verify that later requests fail after logout.
5. **API access token** leads to **Test expiry and wrong audience**. A token signed by the right issuer must still fail if it has expired or was issued for a different API.
6. Both paths end at **Check resource ownership**. Verify that a caller allowed to use the endpoint still cannot read a record outside their assigned account or warehouse.

For a quick check on an HTTPS deployment, compare an unauthenticated portal request, an unauthenticated shipping request, and a shipping request with a valid token. Store a short-lived test token in `SHIPPING_TOKEN` for the last command and avoid shell tracing.

```bash
curl -i "${BASE_URL}/api/orders"
curl -i "${BASE_URL}/api/shipments"
curl -i -H "Authorization: Bearer ${SHIPPING_TOKEN}" "${BASE_URL}/api/shipments"
```

With the shown chains, the first request redirects to sign-in, the second gets `401 Unauthorized`, and the third succeeds if the token is valid for the API and has `shipments.read`. Try a valid token without the scope and expect `403 Forbidden`. Those outcomes locate the failure: the portal needs a session, the API needs an acceptable credential, or an authenticated caller lacks permission.

**Key points**
- Pick credentials based on the caller, the state you need, and the required revocation behavior.
- Test rejection and failover paths as deliberately as successful sign-in.
- Keep credential delivery, authentication, and object authorization separate in your design.
