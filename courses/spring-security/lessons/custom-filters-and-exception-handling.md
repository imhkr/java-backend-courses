# Custom Filters and Exception Handling

The orders team adds partner access to `GET /partner/orders`. Each partner sends a credential in the `X-Partner-Key` header. The team writes a servlet filter—a component that can inspect a request before passing it to the next component—to check the key before the controller runs.

The controller works when the key is valid. But a bad key produces a `500`, and a valid key without permission produces a `403` with a different response format. Both requests stop before the controller, so the team's controller exception handler never sees them.

The fix begins by separating two decisions. Authentication establishes who is calling; authorization decides what that caller may do. An invalid key fails authentication. A valid key that identifies a partner without order-reading permission fails authorization.

The team gives each failure a clear owner. The credential filter handles rejection from its own credential check. Spring Security handles the later permission decision. Both use the same error format, and neither tells callers why a particular key was rejected.

**A custom security filter is a servlet filter placed deliberately in a Spring Security filter chain, with explicit rules for which requests it handles and who writes the response when it rejects one.**

## Start With the Failure Contract

A Spring Security filter chain is an ordered list of filters for a set of requests. For this lesson, the application selects one chain for `/partner/**`. That chain accepts only the partner key as proof of identity; it does not reuse a signed-in user's browser session. The order endpoint requires an authority, a named permission represented here by `orders:read`.

Decide on the response before choosing where to put the filter. A request with no key can continue with no partner identity. The authorization check will reject it if the route requires one. A request with a supplied but invalid key is different: the credential filter rejects it immediately. It must not quietly treat a bad credential as if it were absent.

```mermaid
flowchart TD
    Request["Partner request"] --> Key["Key check"]
    Key -->|"Missing"| Anonymous["No partner identity"]
    Key -->|"Invalid"| Challenge["401 challenge"]
    Key -->|"Valid"| Partner["Authenticated partner"]
    Anonymous --> Permission["Orders permission check"]
    Partner --> Permission
    Permission -->|"No identity"| Challenge
    Permission -->|"Missing authority"| Denied["403 denial"]
    Permission -->|"Authority present"| Orders["Orders controller"]
```

1. The **Partner request** enters the **Key check** before the application serves any orders.
2. A missing key produces **No partner identity** and proceeds to the **Orders permission check**. This lets the route decide whether an identity is required.
3. An invalid key goes directly to the **401 challenge**. The orders controller and the permission check do not run.
4. A valid key creates an **Authenticated partner**, who proceeds to the **Orders permission check** with the authorities assigned to that partner.
5. The **Orders permission check** sends a caller with no identity to the **401 challenge**, denies an authenticated caller without the authority with a **403 denial**, and lets a caller with the authority reach the **Orders controller**.

An authentication entry point is the Spring Security component that starts an authentication response, such as a `401` with a `WWW-Authenticate` challenge. An access denied handler writes the rejection for a caller that Spring Security treats as authenticated but not allowed. Our entry point advertises `PartnerKey`, a private authentication scheme in this example. Document it for clients: the credential itself goes in `X-Partner-Key`, not in `Authorization`.

Keep a separate outcome for a credential store outage. A timeout means the server could not check the credential; it does not mean the client supplied a bad key. That distinction changes what the client should do next and which alerts the team should investigate.

**Key points**
- A missing key can continue without an identity; a rejected key stops at the filter.
- Use `401` for an authentication challenge and `403` for an authenticated caller without permission.
- Keep credential store failures separate from invalid credentials.

## Build the Filter and Its Responses

Use `OncePerRequestFilter` as the base class. It marks a request while the filter is running so a nested invocation can recognize that the filter is already active. Its name does not promise one execution across every possible servlet dispatch. A dispatch is a pass through the servlet container to process a request, including redispatches for asynchronous work or error handling. We will return to those boundaries later.

The filter needs only two collaborators: a verifier that turns a key into a partner identity, and an entry point that writes a rejection. The verifier returns an empty result only for a rejected credential. It must not catch a timeout and return empty.

```java
package com.example.partner;

import java.util.Optional;
import java.util.Set;

@FunctionalInterface
public interface PartnerKeyVerifier {

    Optional<Partner> verify(String key);

    record Partner(String id, Set<String> authorities) {

        public Partner {
            authorities = Set.copyOf(authorities);
        }
    }
}
```

Use one response writer so a direct rejection and a later Spring Security rejection cannot drift apart. The writer uses constant JSON fields. In particular, it never copies the exception message, the supplied key, or the request URL into the body.

```java
package com.example.partner;

import java.io.IOException;
import java.nio.charset.StandardCharsets;

import jakarta.servlet.http.HttpServletResponse;

public final class PartnerErrors {

    private PartnerErrors() {
    }

    public static void unauthorized(HttpServletResponse response) throws IOException {
        response.setHeader("WWW-Authenticate", "PartnerKey realm=\"orders\"");
        write(response, HttpServletResponse.SC_UNAUTHORIZED,
                "{\"code\":\"authentication_required\"}");
    }

    public static void forbidden(HttpServletResponse response) throws IOException {
        write(response, HttpServletResponse.SC_FORBIDDEN,
                "{\"code\":\"access_denied\"}");
    }

    private static void write(HttpServletResponse response, int status, String body)
            throws IOException {
        response.setStatus(status); // Write this body without requesting an error dispatch.
        response.setHeader("Cache-Control", "no-store");
        response.setContentType("application/json");
        response.setCharacterEncoding(StandardCharsets.UTF_8.name());
        response.getWriter().write(body);
    }
}
```

An `Authentication` is Spring Security's representation of a caller and its authorities. The filter first verifies the key, then creates an authenticated token with the partner ID as its principal—the value identifying the caller. It does not put the key in the token. A `SecurityContext` holds the token for downstream security checks and application code.

The filter accepts one header value and a narrow credential format: 32 to 128 characters from the URL-safe alphabet shown in the code. That format is a contract for this example, not proof that a key has enough entropy. Generate production keys using a cryptographically secure random source. Reject duplicate headers rather than choosing whichever value a proxy or servlet container happens to put first.

```java
package com.example.partner;

import java.io.IOException;
import java.util.Enumeration;
import java.util.regex.Pattern;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

import org.springframework.security.authentication.BadCredentialsException;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContext;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.AuthenticationEntryPoint;
import org.springframework.web.filter.OncePerRequestFilter;

public final class PartnerKeyFilter extends OncePerRequestFilter {

    private static final String KEY_HEADER = "X-Partner-Key";
    private static final Pattern KEY_FORMAT = Pattern.compile("[A-Za-z0-9_-]{32,128}");

    private final PartnerKeyVerifier verifier;
    private final AuthenticationEntryPoint entryPoint;

    public PartnerKeyFilter(PartnerKeyVerifier verifier, AuthenticationEntryPoint entryPoint) {
        this.verifier = verifier;
        this.entryPoint = entryPoint;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
            FilterChain chain) throws ServletException, IOException {
        Enumeration<String> values = request.getHeaders(KEY_HEADER);
        if (!values.hasMoreElements()) {
            chain.doFilter(request, response);
            return;
        }

        String key = values.nextElement();
        if (values.hasMoreElements() || !KEY_FORMAT.matcher(key).matches()) {
            reject(request, response);
            return;
        }

        var partner = verifier.verify(key);
        if (partner.isEmpty()) {
            reject(request, response);
            return; // The rejection owns the response; do not continue the chain.
        }

        var authorities = partner.orElseThrow().authorities().stream()
                .map(SimpleGrantedAuthority::new)
                .toList();
        var authentication = UsernamePasswordAuthenticationToken.authenticated(
                partner.orElseThrow().id(), null, authorities);

        SecurityContext context = SecurityContextHolder.createEmptyContext();
        context.setAuthentication(authentication);
        SecurityContextHolder.setContext(context);
        chain.doFilter(request, response);
    }

    private void reject(HttpServletRequest request, HttpServletResponse response)
            throws IOException, ServletException {
        SecurityContextHolder.clearContext();
        entryPoint.commence(request, response, new BadCredentialsException("Partner key rejected"));
    }
}
```

The configuration registers the filter only inside Spring Security, before `AnonymousAuthenticationFilter`. That is the filter that supplies an anonymous token when no authentication is present. The example uses `SessionCreationPolicy.STATELESS` so Spring Security does not use the HTTP session to obtain the security context. It also disables request caching, the mechanism that can save a request for replay after interactive login.

The only authorized route is the shown `GET` endpoint. Keep the application’s other chains in the real deployment. The final fallback below denies unmatched requests so this example does not accidentally leave them outside Spring Security. Cross-site request forgery protection is left at its default; the example does not provide a write route or cookie-based authentication for partner calls.

```java
package com.example.partner;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.AuthenticationEntryPoint;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.AnonymousAuthenticationFilter;

@Configuration(proxyBeanMethods = false)
public class PartnerSecurityConfiguration {

    @Bean
    @Order(1)
    SecurityFilterChain partnerChain(HttpSecurity http, PartnerKeyVerifier verifier)
            throws Exception {
        AuthenticationEntryPoint entryPoint =
                (request, response, failure) -> PartnerErrors.unauthorized(response);

        http.securityMatcher("/partner/**")
                .sessionManagement(sessions ->
                        sessions.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .requestCache(cache -> cache.disable())
                .exceptionHandling(exceptions -> exceptions
                        .authenticationEntryPoint(entryPoint)
                        .accessDeniedHandler((request, response, failure) ->
                                PartnerErrors.forbidden(response)))
                .authorizeHttpRequests(routes -> routes
                        .requestMatchers(HttpMethod.GET, "/partner/orders")
                        .hasAuthority("orders:read")
                        .anyRequest().denyAll())
                .addFilterBefore(new PartnerKeyFilter(verifier, entryPoint),
                        AnonymousAuthenticationFilter.class); // Register only in this chain.

        return http.build();
    }

    @Bean
    @Order(2)
    SecurityFilterChain fallbackChain(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(routes -> routes.anyRequest().denyAll());
        return http.build();
    }
}
```

The controller can now use the authenticated principal without knowing anything about headers. This response is deliberately small: it shows who reached the endpoint and does not pretend to implement partner-specific order queries.

```java
package com.example.partner;

import java.security.Principal;
import java.util.Map;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class PartnerOrdersController {

    @GetMapping("/partner/orders")
    public Map<String, String> orders(Principal principal) {
        return Map.of("partner", principal.getName());
    }
}
```

For a local run, add this verifier in the same package or import its configuration. The public keys below are fixtures, not secrets. Do not package this configuration in a production build. Replace it with one verifier bean that uses your real credential store.

```java
package com.example.partner;

import java.util.Map;
import java.util.Optional;
import java.util.Set;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Profile;

@Configuration(proxyBeanMethods = false)
@Profile("partner-demo")
public class DemoPartnerKeys {

    @Bean
    PartnerKeyVerifier demoVerifier() {
        Map<String, PartnerKeyVerifier.Partner> partners = Map.of(
                "demo_reader_00000000000000000000000000",
                new PartnerKeyVerifier.Partner("warehouse-east", Set.of("orders:read")),
                "demo_billing_0000000000000000000000000",
                new PartnerKeyVerifier.Partner("billing-west", Set.of("billing:read")));
        return key -> Optional.ofNullable(partners.get(key));
    }
}
```

```mermaid
flowchart LR
    Chain["Partner chain"] --> Filter["PartnerKeyFilter"]
    Filter -->|"Verify a supplied, well-formed key"| Verifier["PartnerKeyVerifier"]
    Verifier -->|"Return verified partner or empty result"| Filter
    Filter -->|"Install verified identity"| Context["SecurityContext"]
    Filter -->|"Call on malformed or rejected key"| Entry["Authentication entry point"]
    Context -->|"Principal and authorities"| Rules["Authorization rules"]
    Entry -->|"Write status and body"| Response["401 JSON response"]
```

1. The **Partner chain** calls **PartnerKeyFilter** because the request matches the partner path.
2. For a supplied key that passes the format check, **PartnerKeyFilter** asks **PartnerKeyVerifier** to verify it.
3. On a verified result, the filter populates **SecurityContext** with the partner's identity and authorities. The verifier itself never writes to the context.
4. On a rejected result, the filter calls the **Authentication entry point** and returns without advancing the chain.
5. The **Authorization rules** read the identity and authorities from **SecurityContext** when the chain continues.
6. The **Authentication entry point** writes the **401 JSON response** without invoking the controller.

**Key points**
- Create an authenticated token only after verification; keep the raw key out of it.
- Configure one entry point for both direct filter rejections and later authentication challenges.
- Register the filter in the matching security chain, not as a general servlet filter.

## Under the Hood

The two important boundaries are chain selection and exception scope. Chain selection determines whether your filter runs at all. Exception scope determines whether a throw from your filter can be caught by another filter. You can infer both from the objects that Spring Security builds and the order in which they call one another.

### What exists before the first request

The `partnerChain` bean method configures an `HttpSecurity` builder. `addFilterBefore` associates the filter with a position relative to the registered order of `AnonymousAuthenticationFilter`. When `http.build()` runs, `HttpSecurity` sorts the configured filters and creates a `DefaultSecurityFilterChain` with a request matcher and an ordered filter list. It does not create a new `PartnerKeyFilter` for every request.

At the servlet boundary, `DelegatingFilterProxy` delegates to the Spring bean named `springSecurityFilterChain`. The request passes through that bean to the `FilterChainProxy`, which holds the configured `SecurityFilterChain` instances in order. The chain's matcher answers whether that chain applies. The authorization rules inside a matching chain answer a different question: whether this request is allowed. A request can match `/partner/**` and still be denied by `.anyRequest().denyAll()`.

### What happens on a denied request

The servlet request starts on a container request thread. `FilterChainProxy` applies its `HttpFirewall`, which can reject a request before your custom filter runs. For an accepted request, the proxy checks the chains in order and uses the filters from the first match. It does not try the fallback chain if the first chain returns a `401` or `403`.

In the selected chain, `SecurityContextHolderFilter` establishes a deferred context, meaning the existing context can be supplied when code first needs it. The normal holder strategy uses thread-local storage: code on the current request thread can read the context without receiving it as a method argument. Our filter replaces the context with a fresh one only after verifying a key. `AnonymousAuthenticationFilter` supplies an anonymous token if the context has no `Authentication`. These are request-time operations; the filter instances and their ordering were built at startup.

The next diagram shows a valid key that identifies `billing-west`, which has no `orders:read` authority. It omits the intervening filters to focus on who can catch the authorization failure.

```mermaid
sequenceDiagram
    participant H as Context filter
    participant K as Key filter
    participant T as Translator
    participant A as Authorization
    participant D as Denied handler
    H->>K: Continue with deferred context
    K->>K: Verify key and set context
    K->>T: Continue with partner identity
    T->>A: Call downstream filters
    A-->>T: Throw AccessDeniedException
    T->>D: Handle authenticated denial
    Note over D: Write 403 JSON to the HTTP response
    D-->>T: Return
    T-->>K: Return without rethrowing
    K-->>H: Return from chain
    H->>H: Clear thread context
```

1. **Context filter** (`SecurityContextHolderFilter`) makes the deferred context available and advances the chain toward **Key filter**.
2. **Key filter** (`PartnerKeyFilter`) verifies the key and installs a fresh context with `billing-west` and its `billing:read` authority.
3. **Key filter** continues with the partner identity. The chain reaches **Translator** (`ExceptionTranslationFilter`).
4. **Translator** calls downstream filters inside the scope of its exception handling, reaching **Authorization** (`AuthorizationFilter`).
5. **Authorization** asks the configured `AuthorizationManager` whether the request may proceed. The rule requires `orders:read`, so the denial propagates as an `AccessDeniedException`.
6. **Translator** catches the denial and checks the caller's authentication. Because the partner is authenticated and not anonymous or remember-me, it calls **Denied handler**, the configured `AccessDeniedHandler`.
7. **Denied handler** writes the `403` JSON response and returns to **Translator**.
8. **Translator** returns to **Key filter** without rethrowing the handled exception. The controller was never called.
9. **Key filter** returns to **Context filter** as the call stack unwinds.
10. **Context filter** clears the thread-local context in `finally` so a later request on that thread cannot inherit this partner's identity.

Now follow the two `401` paths. With no key, `PartnerKeyFilter` continues, and the authorization rule eventually denies the anonymous caller. `ExceptionTranslationFilter` recognizes anonymous authentication and calls the entry point instead of the denied handler. With a bad key, `PartnerKeyFilter` calls the same entry point itself. `ExceptionTranslationFilter` has not yet been entered and therefore cannot catch a throw from that credential check. It is a filter around downstream calls, not a process-wide exception listener.

### See It Yourself

Use this `application.yml` in a local run. Activate `partner-demo` only with the fixture configuration above. Trace logging helps you see filter matching and invocation, but do not leave it enabled in production: request details and log volume are both operational concerns.

```yaml
spring:
  profiles:
    active: partner-demo
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
    org.springframework.security.web.access.ExceptionTranslationFilter: TRACE
```

```bash
curl -i http://localhost:8080/partner/orders

curl -i -H 'X-Partner-Key: invalid' \
  http://localhost:8080/partner/orders

curl -i -H 'X-Partner-Key: demo_billing_0000000000000000000000000' \
  http://localhost:8080/partner/orders

curl -i -H 'X-Partner-Key: demo_reader_00000000000000000000000000' \
  http://localhost:8080/partner/orders
```

Expect `401`, `401`, `403`, and `200`, respectively. Set breakpoints in `PartnerKeyFilter.doFilterInternal`, `ExceptionTranslationFilter.doFilter`, and `SecurityContextHolderFilter.doFilter`. The missing-key request reaches the translator; the malformed-key request does not. On the billing request, step into the call from the translator and watch the denial return through the same stack.

**Key points**
- `FilterChainProxy` selects the first matching chain; denial does not trigger a second match.
- `ExceptionTranslationFilter` translates security exceptions thrown by downstream calls.
- `SecurityContextHolderFilter` clears the request thread's context even when the chain fails.

## Make Failure Boring in Production

Credential verification sits on the hot path: every well-formed supplied key that reaches this filter needs a decision before the controller can start. If the verifier calls a remote store, an attacker does not need a valid key to make the application perform that lookup. A format check removes cheap garbage, but well-formed guesses still cost work. Set a short lookup timeout with your store's client, limit concurrent lookups, and avoid retrying each failed request inline. Even with virtual threads, the number of store connections and the store's processing capacity remain finite.

Fail closed: if you cannot verify a presented credential, do not create an authenticated context. But preserve the reason at the boundary. A rejected key gets `401`. A known store failure can get `503 Service Unavailable`. Give the verifier a dedicated exception for recognized availability failures, and catch it around `verify` only. An unexpected programming error is not a store outage; let it surface as a server error.

```mermaid
flowchart TD
    Input["Well-formed key"] --> Store["Credential lookup"]
    Store -->|"Verified"| Continue["Continue with identity"]
    Store -->|"Rejected"| Challenge["401 challenge"]
    Store -->|"Known availability failure"| Unavailable["503 response"]
    Store -->|"Unexpected defect"| Error["Propagate exception"]
```

1. A **Well-formed key** reaches **Credential lookup** only after the filter checks the header.
2. **Credential lookup** returns a verified partner when it has a match. **Continue with identity** installs that identity and advances the chain.
3. **Credential lookup** returns no partner for a rejected key. The **401 challenge** reports authentication failure without naming the reason.
4. A known timeout or unavailable store leads to a **503 response**. No identity is installed, and clients can distinguish the failure from a rejected credential.
5. An unexpected defect takes the **Propagate exception** path. It is not relabeled as a bad key or a store outage. What the client receives depends on the container's error handling and the security rules that apply to any error dispatch.

Here is the wrong catch boundary. This filter is a comparison, not an alternative to register. Its catch covers everything downstream, including the controller, so it can mislabel an unrelated defect as an authentication failure. It can even attempt to write a second response after an endpoint has started sending the first one.

```java
package com.example.partner;

import java.io.IOException;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

import org.springframework.web.filter.OncePerRequestFilter;

public final class CatchEverythingFilter extends OncePerRequestFilter {

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
            FilterChain chain) throws IOException, ServletException {
        try {
            chain.doFilter(request, response); // Wrong: this includes downstream application work.
        } catch (Exception failure) {
            PartnerErrors.unauthorized(response);
        }
    }
}
```

The narrow alternative isolates the lookup. A verifier adapter can throw `StoreUnavailable` for known dependency failures. To use this helper, replace the lookup in `PartnerKeyFilter` with `PartnerLookup.check(verifier, key, response)`. Return immediately on `Unavailable`; on `Checked`, use its optional partner just as the original filter does. This shape makes an unavailable store impossible to confuse with an empty result.

```java
package com.example.partner;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Optional;

import jakarta.servlet.http.HttpServletResponse;

public final class PartnerLookup {

    private PartnerLookup() {
    }

    public static Result check(PartnerKeyVerifier verifier, String key,
            HttpServletResponse response) throws IOException {
        try {
            return new Checked(verifier.verify(key)); // Only the lookup belongs in this catch.
        } catch (StoreUnavailable failure) {
            response.setStatus(HttpServletResponse.SC_SERVICE_UNAVAILABLE);
            response.setHeader("Cache-Control", "no-store");
            response.setContentType("application/json");
            response.setCharacterEncoding(StandardCharsets.UTF_8.name());
            response.getWriter().write("{\"code\":\"credential_store_unavailable\"}");
            return new Unavailable();
        }
    }

    public sealed interface Result permits Checked, Unavailable {
    }

    public record Checked(Optional<PartnerKeyVerifier.Partner> partner) implements Result {
    }

    public record Unavailable() implements Result {
    }

    public static final class StoreUnavailable extends RuntimeException {

        public StoreUnavailable(Throwable cause) {
            super("Partner credential store unavailable", cause);
        }
    }
}
```

A response is committed once its status and headers have been sent. After that, your code cannot turn it into a clean JSON error by setting a new status. That is why the key filter makes its decision before continuing. It is also why catching `Exception` and adding an `isCommitted()` check does not fix the design: before commitment, the catch still misclassifies downstream failures.

Keep filter instances free of mutable per-request fields. The same instance can serve many connections concurrently; a field such as `currentPartner` could expose one caller's identity to another. Keep the identity in a local variable or the request's security context. The default `OncePerRequestFilter` behavior skips asynchronous and error redispatches. If you introduce asynchronous endpoints, verify what authentication is available on the thread doing the work; do not assume a thread-local identity follows an arbitrary executor task. Also test error dispatches in the real container: the fallback chain can deny a dispatch to a path outside `/partner/**`, so an unhandled exception does not necessarily reach the error renderer you intended.

Finally, distinguish operational signals without giving secrets to your telemetry system. Count rejected keys, permission denials, and store outages separately. Measure lookup latency. Do not use raw keys, partner IDs, or arbitrary request paths as metric labels; each distinct label value adds a time series. If you cache verified identities to reduce load, set the lifetime against your revocation requirement. A cached authorization result can continue admitting a revoked partner until the cache entry expires or is invalidated.

**Key points**
- Bound the cost of checking well-formed but invalid credentials.
- Catch verifier availability failures at the lookup, never around `chain.doFilter`.
- Keep identities out of shared filter fields and secrets out of logs and metrics.
- Test redispatch behavior before relying on the same error contract for asynchronous work.

## What a Custom Security Filter Is NOT

A custom filter is useful when the application has a request-level protocol the standard filters do not handle. It is not the default place for every new security requirement. Before extending it, decide which component owns the behavior.

```mermaid
flowchart TD
    Need["New security requirement"] -->|"Standard bearer token"| Resource["Resource server support"]
    Need -->|"Private credential transport"| Filter["Custom authentication filter"]
    Need -->|"Can partner see this order"| Service["Service authorization"]
    Need -->|"Format filter rejection"| Handler["Security response handler"]
```

1. A **New security requirement** for a standard bearer token belongs in **Resource server support**, which already knows how to handle that transport.
2. A **New security requirement** for a private credential transport may need a **Custom authentication filter**, like this lesson's header check.
3. A **New security requirement** to decide whether a partner may see a particular order belongs in **Service authorization**, where the application can evaluate order ownership.
4. A **New security requirement** to format a filter rejection belongs in a **Security response handler** that can write the response at the point of failure.

### Not a Replacement for Built-In Authentication

If clients already send standard bearer tokens, start with Spring Security's OAuth 2.0 resource server support rather than parsing tokens in a new filter. A custom filter gives you control over the transport and error contract, but it also makes you responsible for credential extraction, ambiguous input, failure classification, and context setup. The partner filter exists because this example has a private header contract.

### Not the Place for Order Ownership

`orders:read` does not mean that `warehouse-east` can read orders from `billing-west`. The route check authorizes an operation; the service or data access layer must restrict which records the operation exposes. Do not query order ownership in the key filter. Doing so couples authentication to a route's business model and leaves other callers of the service without the same protection.

### Not a Controller Advice Hook

Spring MVC's `@ControllerAdvice` can define exception handlers for failures resolved during MVC request processing. A filter ahead of `DispatcherServlet`, the servlet that dispatches requests to MVC handlers, can reject a request before that processing begins. Moving a filter exception into controller advice by assumption leaves a gap. Wire an entry point or denied handler at the security boundary instead; share the response format without expecting one exception mechanism to cover both layers.

**Key points**
- Prefer built-in authentication when it already implements the protocol you use.
- Keep object-level authorization close to the data and service operation.
- Handle a filter rejection in the security layer, not in controller advice.

## Putting It All Together

Verify the response contract through the actual selected chain, not only by calling the filter with a mock verifier. A unit test can prove that malformed input stops the filter. An HTTP test also checks the filter's position, who catches a denial, whether the challenge is present, and whether a successful response actually reaches MVC. The four main scenarios belong in the same test suite so changing one path does not silently break the others.

```mermaid
flowchart LR
    Test["HTTP contract test"] -->|"No key"| Missing["401 with challenge"]
    Test -->|"Bad key"| Invalid["401 with same body"]
    Test -->|"Valid without permission"| Denied["403 without challenge"]
    Test -->|"Valid with permission"| Success["200 with partner"]
```

1. An **HTTP contract test** sends no key and expects **401 with challenge**, showing that authorization can start authentication for an anonymous caller.
2. An **HTTP contract test** sends a bad key and expects **401 with same body**, showing that direct filter rejection uses the same contract.
3. An **HTTP contract test** sends a valid key without permission and expects **403 without challenge**, showing that another attempt with the same credential cannot fix the permission decision.
4. An **HTTP contract test** sends a valid key with permission and expects **200 with partner**, showing that the controller receives the verified identity.

This smoke test runs against the local fixture configuration. It uses `BASE_URL` as the base URL when set, defaults to `http://localhost:8080` otherwise, checks headers case-insensitively, and compares the bodies for missing and invalid credentials. Only use these literal fixture values against the demo application.

```bash
#!/usr/bin/env bash
set -euo pipefail

base_url="${BASE_URL:-http://localhost:8080}"
work_dir="$(mktemp -d)"
trap 'rm -rf "$work_dir"' EXIT

check_orders() {
  local name="$1" expected="$2" status
  shift 2
  status="$(curl --silent --show-error \
    --dump-header "$work_dir/$name.headers" \
    --output "$work_dir/$name.body" \
    --write-out '%{http_code}' \
    "$@" "$base_url/partner/orders")"
  test "$status" = "$expected"
}

check_orders missing 401
check_orders invalid 401 -H 'X-Partner-Key: invalid'
check_orders denied 403 \
  -H 'X-Partner-Key: demo_billing_0000000000000000000000000'
check_orders allowed 200 \
  -H 'X-Partner-Key: demo_reader_00000000000000000000000000'

grep -qi '^WWW-Authenticate: PartnerKey realm="orders"' "$work_dir/missing.headers"
grep -qi '^WWW-Authenticate: PartnerKey realm="orders"' "$work_dir/invalid.headers"
test "$(cat "$work_dir/missing.body")" = '{"code":"authentication_required"}'
cmp "$work_dir/missing.body" "$work_dir/invalid.body"
if grep -qi '^WWW-Authenticate:' "$work_dir/denied.headers"; then
  exit 1
fi
test "$(cat "$work_dir/denied.body")" = '{"code":"access_denied"}'
test "$(cat "$work_dir/allowed.body")" = '{"partner":"warehouse-east"}'
```

Before rollout, add a well-formed but unknown key case so the test exercises a verifier rejection, not just a format rejection. Add a duplicate-header case with otherwise valid values. If you use the availability handler, make a test verifier throw `StoreUnavailable` and assert `503`, no challenge, and no controller invocation. Where a reverse proxy sits in front, repeat the duplicate-header test through it to check how it forwards or combines header values.

The design holds when each piece does one job: the filter verifies the credential, authorization checks the requested operation, and the component that owns the failure writes the response. If a new rejection appears, find where the request stopped before deciding which handler to change.

**Key points**
- Test both `401` paths: they reach the same handler through different call stacks.
- Prove that the valid-but-forbidden path returns `403` without a challenge.
- Exercise malformed input, verifier rejection, and verifier unavailability as distinct cases.
