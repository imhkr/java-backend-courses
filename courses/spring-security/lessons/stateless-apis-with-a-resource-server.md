# Stateless APIs with a Resource Server

The invoices API works on one instance. A user signs in, the API sets a session cookie, and later requests use that cookie to find the signed-in user. Then you add a second instance. Requests that land there fail unless you share the sessions or keep sending each user back to the same instance.

You decide that the API should stop owning browser sign-in. A separate authorization server signs users in and issues an *access token*: a credential that a client presents when calling an API. The client sends that token on every request, so either invoices instance can handle the call.

Your first test still exposes a problem. A client sends a correctly signed token issued for the reporting API, and the invoices API accepts it. The signature proves who issued the token and that its contents were not changed. It does not prove that the issuer meant this API to receive it.

You fix the trust rules and test three cases. A reporting token gets `401 Unauthorized`. A valid invoices token without read permission gets `403 Forbidden`. A valid invoices token with read permission can still get `404 Not Found` if the requested invoice belongs to someone else.

**A stateless OAuth 2.0 resource server is an API that authenticates each request using its access token, applies its own authorization rules, and neither loads nor saves the caller’s authentication in an HTTP session.**

## Decide What the API Trusts

OAuth 2.0 separates the party that issues a credential from the party that protects the data. The *authorization server* issues the access token. The *client* presents it. The *resource server* checks it before serving a protected resource, such as an invoice. In this lesson the client sends the token in the `Authorization: Bearer` header. *Bearer* means possession is enough to present the credential: a stolen token can be replayed while it remains usable.

We use a signed JSON Web Token, or *JWT*. A JWT carries named pieces of data called *claims*. A signature lets the API verify the token using a trusted public key; it does not hide the claims. The *issuer* claim, `iss`, names the authorization server. The *audience* claim, `aud`, identifies the recipients the token is for. The *subject* claim, `sub`, identifies the caller within that issuer’s namespace. In this example the issuer and API agree that `sub` is a nonblank account ID for invoice readers.

A *scope* is a permission granted to the client in the token, such as `invoices.read`. Treat it as eligibility to attempt an operation, not proof that the caller owns its target. The read decision has three parts: accept the credential, require the read scope, and constrain the invoice lookup to the authenticated subject.

```mermaid
flowchart TD
    Request["Invoice request"] --> Token["Check token"]
    Token -->|Rejected| Unauthorized["401 Unauthorized"]
    Token -->|Accepted| Scope["Check invoices.read"]
    Scope -->|Missing| Forbidden["403 Forbidden"]
    Scope -->|Present| Lookup["Find invoice for subject"]
    Lookup -->|No match| NotFound["404 Not Found"]
    Lookup -->|Match| Success["200 OK"]
```

1. **Invoice request** reaches **Check token**, which requires a bearer credential and checks its signature and claims against the API’s trust rules.
2. If the credential is missing or rejected, the request ends at **401 Unauthorized**. There is no authenticated caller on which to base an invoice decision.
3. If the credential is accepted, **Check invoices.read** asks whether the authenticated caller has the required scope. A missing scope leads to **403 Forbidden**.
4. With the scope present, **Find invoice for subject** looks up the requested ID within the authenticated subject’s invoices. If there is no match, **404 Not Found** covers both an absent invoice and an invoice owned by someone else.
5. A match returns **200 OK** with that subject’s invoice. Each earlier check answers a different question and cannot replace the lookup.

The issuer must give your API a clear token contract. If the same issuer signs tokens for several purposes, arrange for an audience or another validated claim that distinguishes access tokens for this API from other credentials. An OpenID Connect ID token, for example, tells a client about a sign-in. It is not an API access token. A signature check alone cannot distinguish the two.

**Key points**
- The authorization server issues the credential; the resource server decides what it accepts and what it permits.
- Check the intended recipient, not just the signature.
- A scope permits an operation; it does not grant ownership of every record.

## Build the Invoices API

Use `spring-boot-starter-webmvc` and `spring-boot-starter-security-oauth2-resource-server` in a Spring Boot `4.2.0` project. The first provides the servlet web stack. The second brings in Spring Security’s resource-server and JWT support. Add the usual Boot application entry point, and keep the classes in a package it scans.

Set the issuer and audience in `application.yml`. The issuer is a trust decision made in deployment configuration, not an address taken from an incoming token. With issuer-based configuration, Boot supplies a `JwtDecoder`, the component that decodes and validates JWTs. The authorization server must publish the metadata and public keys that the configured decoder needs.

```yaml
spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: https://id.example.com/realms/billing
          audiences:
            - invoices-api
```

A `SecurityFilterChain` is the ordered set of security filters that handles a matching request. This application has one chain. It authenticates bearer JWTs, requires `SCOPE_invoices.read` on invoice reads, and denies routes not explicitly listed. An *authority* is a string Spring Security uses in an authorization decision. The default JWT converter reads the `scope` or `scp` claim and prefixes each value with `SCOPE_`. The token therefore carries `invoices.read`, not `SCOPE_invoices.read`.

```java
package com.example.invoices;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class InvoiceSecurity {

    @Bean
    SecurityFilterChain invoiceApi(HttpSecurity http) throws Exception {
        return http
                .sessionManagement(sessions ->
                        sessions.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .requestCache(cache -> cache.disable())
                .csrf(csrf -> csrf.disable()) // This chain accepts only header bearer credentials.
                .authorizeHttpRequests(requests -> requests
                        .requestMatchers(HttpMethod.GET, "/invoices/**")
                        .hasAuthority("SCOPE_invoices.read")
                        .anyRequest().denyAll())
                .oauth2ResourceServer(resourceServer ->
                        resourceServer.jwt(Customizer.withDefaults()))
                .build();
    }
}
```

`STATELESS` means Spring Security does not use an HTTP session to recover or persist authentication. Disabling the request cache also makes it explicit that the API does not save a denied request to replay after login. Disabling cross-site request forgery (CSRF) protection is a separate decision: this chain authenticates only from a bearer header that the client sets explicitly. If you add a cookie-based credential that browsers attach automatically, reconsider CSRF protection even if you still do not use sessions.

Use the validated principal in the controller. A *principal* is the authenticated identity exposed to application code; with the default JWT converter, its value is a `Jwt`. Do not let a query parameter choose which subject’s data to read. This example uses a small in-memory store so that the ownership boundary is visible without introducing database setup.

```java
package com.example.invoices;

import java.util.Map;
import java.util.Optional;
import java.util.UUID;

import org.springframework.stereotype.Repository;

@Repository
public class InvoiceStore {

    private final Map<UUID, Invoice> invoices = Map.of(
            UUID.fromString("f27d6293-be21-43d1-99e7-b87a1634b6c6"),
            new Invoice(UUID.fromString("f27d6293-be21-43d1-99e7-b87a1634b6c6"),
                    "acct-42", 12_900));

    public Optional<Invoice> findForSubject(UUID invoiceId, String subject) {
        return Optional.ofNullable(invoices.get(invoiceId))
                .filter(invoice -> invoice.ownerSubject().equals(subject));
    }

    public record Invoice(UUID id, String ownerSubject, long totalCents) {}
}
```

```java
package com.example.invoices;

import java.util.UUID;

import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/invoices")
public class InvoiceController {

    private final InvoiceStore invoices;

    public InvoiceController(InvoiceStore invoices) {
        this.invoices = invoices;
    }

    @GetMapping("/{invoiceId}")
    public ResponseEntity<InvoiceResponse> read(
            @PathVariable("invoiceId") UUID invoiceId,
            @AuthenticationPrincipal Jwt principal) {
        return ResponseEntity.of(invoices.findForSubject(invoiceId, principal.getSubject())
                .map(invoice -> new InvoiceResponse(invoice.id(), invoice.totalCents())));
    }

    public record InvoiceResponse(UUID id, long totalCents) {}
}
```

```mermaid
flowchart LR
    Client["Client"] -->|Bearer header| Chain["Invoice security chain"]
    Chain -->|Allowed request| Controller["Invoice controller"]
    Controller -->|ID and subject| Store["Invoice store"]
    Store -->|Owned invoice or empty| Controller
    Controller -->|HTTP response| Client
```

1. **Client** sends the bearer credential to **Invoice security chain**. The chain authenticates it and checks the route’s required authority.
2. Only an allowed request reaches **Invoice controller**. Spring MVC supplies the validated JWT as the principal; the controller reads the invoice ID from the path.
3. **Invoice controller** passes both the ID and the authenticated subject to **Invoice store**. The caller cannot change the subject by adding another request parameter.
4. **Invoice store** returns an owned invoice or an empty result to **Invoice controller**. In a database-backed implementation, make both ID and owner part of the query predicate so that a row from another owner never reaches the business code.
5. **Invoice controller** returns the HTTP response to **Client**. Its response record exposes the invoice ID and amount, not the internal ownership field.

Try it with a token issued for `invoices-api` with subject `acct-42` and scope `invoices.read`. Set `ACCESS_TOKEN` locally without putting it in a shared script or terminal transcript. The command prints the HTTP status and response headers as well as the body.

```bash
curl -i \
  -H "Authorization: Bearer ${ACCESS_TOKEN:?Set a test access token}" \
  http://localhost:8080/invoices/f27d6293-be21-43d1-99e7-b87a1634b6c6
```

Use plain HTTP only for local testing. Outside that environment, use TLS on the paths that carry bearer credentials. Anyone who can read a bearer token can use it; signing the JWT does nothing to prevent that.

**Key points**
- Configure both `issuer-uri` and `audiences`; each rules out a different kind of wrong token.
- Match `SCOPE_invoices.read` in Spring Security and grant `invoices.read` at the issuer.
- Pass the validated subject into the data lookup, not a caller-supplied account ID.
- `STATELESS` governs authentication persistence; it is not a substitute for evaluating CSRF risk.

## Under the Hood

At startup, Boot configures a `JwtDecoder` from `application.yml` because the application has not supplied its own. Building `invoiceApi` assembles the filters and records which authorization rule applies to each request. JWT resource-server configuration sets up a `BearerTokenAuthenticationFilter` and a `JwtAuthenticationProvider`. The provider gets the decoder and a converter that turns validated claims into Spring Security authorities. These objects are shared across requests; they do not contain a permanent signed-in caller.

Do not equate construction of the filter chain with fetching signing keys. Issuer discovery resolves the server’s metadata to find a *JSON Web Key Set*, or JWKS, a document containing public keys the server publishes for verification. Discovery may be deferred until use; fetching keys is a separate operation from constructing the filters. Once keys are cached, the server can normally verify requests locally. A cold instance or a token signed with a newly published key can make external I/O part of the request path.

```mermaid
sequenceDiagram
    participant Chain as Sec chain
    participant Bearer as Bearer filter
    participant Provider as JWT provider
    participant Decoder as JWT decoder
    participant MVC as MVC
    Chain->>Bearer: Pass current request
    Bearer->>Provider: Authenticate bearer token
    Provider->>Decoder: Decode and validate
    Decoder-->>Provider: Validated JWT
    Provider-->>Bearer: JWT authentication
    Bearer->>Chain: Continue with context
    Chain->>MVC: Allow invoice read
    MVC-->>Chain: Return invoice response
```

1. **Sec chain** passes the current request to **Bearer filter**. The chain has established the request’s security context, which holds the current authentication, without loading one from an HTTP session.
2. **Bearer filter** extracts the credential from the header. It passes an unauthenticated bearer-token object to an authentication manager, which routes the request to **JWT provider**. The manager is omitted from the picture to keep the call order readable.
3. **JWT provider** asks **JWT decoder** to decode and validate the credential. Parsing a claim is not the same as authenticating it; usable claims come back only after verification and validation.
4. **JWT decoder** returns the **Validated JWT** to **JWT provider**. The provider converts the claims to authorities and constructs the authenticated result.
5. **JWT provider** returns **JWT authentication** through the manager to **Bearer filter**. The result holds the JWT principal and the authorities for this caller.
6. **Bearer filter** puts that result in the security context and continues **Sec chain**. The authorization filter now has an authenticated caller against which to check `SCOPE_invoices.read`.
7. **Sec chain** allows the invoice read and dispatch proceeds to **MVC**. MVC resolves `@AuthenticationPrincipal` from the context, and the controller performs the subject-constrained lookup.
8. **MVC** returns the invoice response through **Sec chain**. As processing unwinds, Spring Security clears the thread-bound context so the next request on that worker cannot inherit the prior caller.

Here is the synchronous path in more detail. A servlet-container worker handles the request. `DelegatingFilterProxy` delegates to Spring Security’s `FilterChainProxy`, which selects the first matching security chain. `SecurityContextHolderFilter` sets up the context for this request. The default `SecurityContextHolder` strategy uses thread-local storage, meaning a context attached to one worker thread is not automatically visible to another. The diagram follows a normal synchronous request; do not assume a task you submit to your own executor inherits its identity.

`BearerTokenAuthenticationFilter` uses a `BearerTokenAuthenticationConverter` by default. The converter uses `DefaultBearerTokenResolver` to read the bearer credential from the `Authorization` header and wraps it in a `BearerTokenAuthenticationToken`. The filter passes that object to the `AuthenticationManager`. The usual `ProviderManager` dispatches to `JwtAuthenticationProvider`, which supports that input type. This split keeps the HTTP rules for obtaining a credential out of the code that validates it.

Inside `JwtAuthenticationProvider`, `JwtDecoder.decode` is the boundary that separates raw input from a validated `Jwt`. With the standard Nimbus-based decoder, signature verification uses public key material associated with the configured authorization server. A token may carry a `kid`, a key identifier used to help select the verification key. It does not get to choose a different trusted issuer or key source. With the configuration shown, claim validation checks the issuer and expected audience, and the standard timestamp validator checks expiration and not-before timestamps when present. A not-before time says when a token becomes usable. If your token contract requires a claim to be present, distinguish a presence requirement from validation of its value when present.

After decoding, `JwtAuthenticationConverter` creates a `JwtAuthenticationToken`. Its default `JwtGrantedAuthoritiesConverter` maps the scope strings to authorities. The filter places that authenticated object into a `SecurityContext` for the current request. Later, `AuthorizationFilter` asks the configured `AuthorizationManager` for a decision. Only after that decision succeeds does the controller run. `AuthenticationPrincipalArgumentResolver` resolves the controller argument from the authentication’s principal; it neither reparses the header nor checks the signature a second time.

Failures leave this path at different points. An invalid bearer token fails in the bearer-authentication path, which invokes the authentication entry point rather than continuing to the controller. With no bearer credential, the filter can continue, but a protected route cannot authorize an anonymous caller; `ExceptionTranslationFilter` starts authentication by invoking the entry point. The bearer entry point uses the `WWW-Authenticate` response header to tell the client about the challenge. An authenticated caller that lacks the required scope instead reaches the access-denied handling and receives `403 Forbidden`. The controller’s `404 Not Found` is a business result, not a filter error.

### See It Yourself

Set the security logger to `TRACE` in a local profile, then send the same invoice request with no header, with a valid token missing `invoices.read`, and with a valid read token. Look at the filter invocation order and compare it with the HTTP status. Avoid leaving trace logging enabled on a busy production service.

```yaml
logging:
  level:
    org.springframework.security: TRACE
```

Set breakpoints in `BearerTokenAuthenticationFilter.doFilterInternal`, `JwtAuthenticationProvider.authenticate`, and `AuthorizationFilter.doFilter`. A request with no token never reaches `JwtAuthenticationProvider.authenticate`. A token for the wrong audience reaches the provider but never reaches the controller. To watch principal resolution on an allowed request, break in `AuthenticationPrincipalArgumentResolver.resolveArgument`. Inspect the type and authority names; there is no need to print the credential.

**Key points**
- The filter chain is built at startup; caller identity and authorization decisions are built per request.
- `BearerTokenAuthenticationFilter` extracts the credential; `JwtAuthenticationProvider` delegates validation to `JwtDecoder`.
- Only validated claims become authorities or controller inputs.
- The request’s security context is cleared when processing finishes, even though worker threads are reused.

## Keep It Predictable Under Load

A JWT avoids a per-request lookup of the user’s login session. That trades session-store work for local signature verification and periodic key retrieval. At steady state, repeated signature checks consume CPU even when the same token returns on every call. On a cold start or during key rotation, a decoder that needs an uncached key may have to wait for the remote JWKS endpoint on the servlet request thread. A fleet restart can multiply that outbound demand at the same time inbound traffic is returning.

```mermaid
flowchart TD
    Check["Verify token signature"] --> Keys["Find trusted public key"]
    Keys -->|Usable cached key| Verify["Verify locally"]
    Keys -->|Key material needed| Fetch["Fetch issuer key set"]
    Fetch -->|Matching key available| Verify
    Fetch -->|No usable key| Fail["Authentication cannot succeed"]
    Verify -->|Invalid signature| Fail
    Verify -->|Valid signature| Claims["Validate claims"]
```

1. **Verify token signature** starts by asking **Find trusted public key** for verification material from the configured trust source.
2. A usable cached key goes directly to **Verify locally**. That path needs CPU for the signature check but no key-server round trip.
3. When key material is needed and the decoder fetches or refreshes it, **Fetch issuer key set** contacts the configured key endpoint. Missing key material and network time affect the request’s latency.
4. If the fetch makes a matching key available, **Verify locally** uses it. If there is no usable key, **Authentication cannot succeed**; the service must not accept the token to preserve availability.
5. At **Verify locally**, an invalid signature also leads to **Authentication cannot succeed**. A valid signature advances to **Validate claims**, where the API still has to apply issuer, audience, and time rules.

Coordinate rotation with the issuer. Publish the new public key before issuing tokens signed with it. Keep the old public key published until the last old token can no longer be accepted, allowing for the time tolerance in your validation policy. Test rotation with warmed and cold instances. Separately test an unreachable key endpoint: warm instances can keep verifying with usable cached keys, but that does not establish that newly started instances can authenticate traffic. Measure CPU, request latency and error rates, and outbound key-fetch failures; a key-fetch outage is not fixed by adding servlet threads indefinitely.

If you want to remove metadata discovery from the path, configure the trusted key endpoint directly **and retain the issuer and audience checks**. This makes the endpoint a deployment setting that your team must keep current. It does not eliminate key retrieval or key rotation.

```yaml
spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: https://id.example.com/realms/billing
          jwk-set-uri: https://id.example.com/realms/billing/protocol/openid-connect/certs
          audiences:
            - invoices-api
```

A common mistake is to add a custom `JwtDecoder` just to specify that endpoint. Boot backs off when you supply your own decoder, so you must not assume its issuer and audience configuration still applies. This is the wrong replacement for the previous YAML:

```java
package com.example.invoices;

import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder;

public final class IncompleteInvoiceDecoders {

    private IncompleteInvoiceDecoders() {}

    public static JwtDecoder create() {
        return NimbusJwtDecoder.withJwkSetUri(
                "https://id.example.com/realms/billing/protocol/openid-connect/certs")
                .build(); // This alone does not enforce the invoice issuer and audience.
    }
}
```

The direct-endpoint YAML is the right version when all you need is a fixed location for public keys. If you really need a custom decoder, own the whole validator contract and prove it with correctly signed tokens for both the right and wrong audiences. A test that rejects a malformed string does not detect a missing audience rule.

Do not log the `Authorization` header, complete JWTs, or arbitrary claims. A token in a trace can become a usable credential for anyone with access to that trace. Use bounded labels for diagnostics, such as missing credential, rejected credential, denied scope, or failed key retrieval. Distinguish credential problems from a dependency outage in your internal telemetry without exposing verification details to the caller. When authentication failures increase, check which group changed before treating it as an authorization bug.

**Key points**
- Cached verification removes routine key-server calls, not signature-checking CPU cost.
- Rotation and cold starts can expose an outbound dependency that is invisible in steady state.
- A custom decoder makes you responsible for the full validation policy.
- Diagnose with bounded failure categories, not raw credentials or claim values.

## What a Stateless Resource Server Is NOT

```mermaid
flowchart TD
    API["Resource server"] -->|Accepts credentials| Issuer["Issuer owns token issuance"]
    API -->|Enforces access| Data["Application owns record access"]
    API -->|Validates presented token| Policy["Token policy owns usable lifetime"]
```

1. **Resource server** accepts credentials rather than issuing them. **Issuer owns token issuance**, including the decision to create an access token for this API.
2. **Resource server** enforces HTTP-level access and passes the caller to code that owns the business decision. **Application owns record access**, including which invoices the subject can see.
3. **Resource server** validates the presented token. **Token policy owns usable lifetime**: the issuer’s credential policy and the API’s validators determine how long that token can be accepted.

### Not a Login or Token-Issuing Endpoint

The API expects an access token already issued by a trusted server. A `401 Unauthorized` with a bearer challenge is not a redirect to a login page. The client is responsible for obtaining an appropriate token from the authorization server. Do not add a password endpoint to the API just to make a failed bearer request succeed. That would give the invoices service a second authentication contract to operate and audit.

### Not a Replacement for Record Authorization

The wrong version below uses the requested owner rather than the authenticated owner. Exposing this method through a scoped route would let any caller with the read scope choose whose invoice to retrieve, if they know its ID and owner. Requiring a UUID does not make the invoice private.

```java
package com.example.invoices;

import java.util.Optional;
import java.util.UUID;

public final class CallerSelectedInvoiceLookup {

    private final InvoiceStore invoices;

    public CallerSelectedInvoiceLookup(InvoiceStore invoices) {
        this.invoices = invoices;
    }

    public Optional<InvoiceStore.Invoice> read(UUID invoiceId, String requestedOwner) {
        return invoices.findForSubject(invoiceId, requestedOwner); // The caller chooses the owner.
    }
}
```

The correct version is `InvoiceController`: use `principal.getSubject()` as the owner input. This example trusts one issuer. If you later accept two, a bare `sub` may be ambiguous because the issuers can assign the same subject string to different people. Map the validated issuer and subject together to an internal account ID, or store the pair as the ownership key.

### Not Instant Revocation or Zero State

An offline JWT check does not ask whether a user has just been disabled. If the token still satisfies the API’s checks, the request can succeed after the account decision at the issuer changes. Short-lived access tokens bound that gap. If the business requires a central decision on each request, consider opaque bearer tokens validated through *introspection*, an authenticated query to the authorization server about whether a token is active. That design can still be stateless with respect to HTTP sessions, but it adds dependency latency and an availability decision. Caching introspection results trades some freshness for fewer remote calls.

**Key points**
- Accept API access tokens; leave sign-in and token issuance to the appropriate server.
- Derive ownership from authenticated identity, never from a caller-selected owner.
- Stateless authentication does not imply immediate revocation or the absence of caches and application data.

## Putting It All Together

Test the route policy separately from token validation. A web test that inserts a JWT principal directly is useful for testing scope and ownership decisions. It does not prove that the decoder rejects a wrong audience, expired credential, or invalid signature. In a separate test, send a real `Authorization` header with tokens signed by a controlled test key and run them through the configured decoder. Use the same issuer and audience rules as the application, even if the issuer and key endpoint are local test services.

```mermaid
flowchart TD
    Contract["Invoice security contract"] --> Policy["Test route policy"]
    Contract --> Validation["Test decoder trust"]
    Contract --> Operations["Test key endpoint behavior"]
    Policy --> Business["Scope and ownership decisions"]
    Validation --> Credentials["Signature and claim decisions"]
    Operations --> Rotation["Cold start and rotation decisions"]
```

1. **Invoice security contract** splits into **Test route policy**, **Test decoder trust**, and **Test key endpoint behavior**. Each test group exercises a different layer rather than using one positive response as proof of all three.
2. **Test route policy** checks **Scope and ownership decisions**. Give the API an authenticated principal and verify both missing-scope denial and account isolation.
3. **Test decoder trust** checks **Signature and claim decisions**. Use real bearer headers and vary the signature, issuer, audience, and timestamps independently.
4. **Test key endpoint behavior** checks **Cold start and rotation decisions**. Start with no cached keys, exercise overlap between old and new signing keys, then test an unavailable endpoint without weakening validation.

Here is the route-policy slice. Add `spring-boot-starter-webmvc-test` and `spring-security-test` as test dependencies. `jwt()` supplies authentication to the test request. The `@MockitoBean` decoder satisfies the filter-chain dependency without contacting an issuer; the two tests deliberately do not test decoding.

```java
package com.example.invoices;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request
        .SecurityMockMvcRequestPostProcessors.jwt;

@WebMvcTest(InvoiceController.class)
@Import({InvoiceSecurity.class, InvoiceStore.class})
class InvoicePolicyTest {

    private static final String INVOICE_PATH =
            "/invoices/f27d6293-be21-43d1-99e7-b87a1634b6c6";

    private final MockMvcTester mvc;

    @MockitoBean
    private JwtDecoder decoder;

    @Autowired
    InvoicePolicyTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void deniesOwnerWithoutReadScope() {
        assertThat(mvc.get().uri(INVOICE_PATH)
                .with(jwt().jwt(token -> token.subject("acct-42"))
                        .authorities(new SimpleGrantedAuthority("SCOPE_invoices.write"))))
                .hasStatus(403);
    }

    @Test
    void hidesAnotherAccountsInvoiceFromReader() {
        assertThat(mvc.get().uri(INVOICE_PATH)
                .with(jwt().jwt(token -> token.subject("acct-99"))
                        .authorities(new SimpleGrantedAuthority("SCOPE_invoices.read"))))
                .hasStatus(404);
    }
}
```

Run the project’s Maven wrapper, if present, with `./mvnw -Dtest=InvoicePolicyTest test`, or use `mvn -Dtest=InvoicePolicyTest test`. For the decoder test, start with a correctly signed token for `acct-42` that produces `200`. Change only `aud` and sign again; expect `401`, not `403`. Restore the audience, remove the read scope, and expect `403`. Change only the subject on an otherwise valid read token and expect `404`. Changing one input at a time tells you which boundary produced the result.

Finally, send a second request without the bearer header after a successful one. It must get `401` even if it uses the same client connection. Repeat against another instance with the original valid header: it should succeed without copying a login session. Those two checks exercise the property that motivated the migration: requests can move between instances, but authentication cannot carry over from one request to the next.

**Key points**
- Test policy with an injected principal and token trust with real signed bearer credentials.
- Distinguish rejected credentials (`401`), missing permission (`403`), and inaccessible records (`404`).
- Verify the behavior on a cold instance and across signing-key changes, not only on a warm happy path.
- A request without credentials must fail even immediately after one that succeeded.
