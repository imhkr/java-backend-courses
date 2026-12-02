# Authentication at the Gateway

Your order service starts as a single Spring application. A client sends `GET /api/orders/42` with an access token, the application checks the token, and the order handler decides whether that caller can read order `42`. There is one public address and one place to reject a bad credential.

Then you put an API gateway in front of Orders and Billing. An **API gateway** is an HTTP entry point that selects a backend service and forwards the request to it. Without a security check at that entry point, even a request with an expired token can consume an outbound connection and reach Orders before anyone rejects it.

You move the first check to the gateway. Now a request with a token that fails expiration validation stops there. A request with a valid token but no permission to read orders also stops there. The gateway lets through a valid token with the required permission, but it still does not know who owns order `42`.

Orders makes that last decision using its own data. It also validates the token itself, so a network path that bypasses the gateway does not bypass the service’s security. The result is an early check at the edge and a separate decision where the business data lives.

**Authentication at the gateway is verifying the caller’s credential at the HTTP entry point before forwarding the request to a backend service.**

## Decide What the Gateway Can Know

**Authentication** answers “Who is calling, and do I trust the evidence?” **Authorization** answers “May this caller do this?” The gateway does both, but its authorization decision uses facts it can see without loading an order: the HTTP method, the request path, and permissions carried by the token.

An **authorization server** issues access tokens. An **OAuth 2.0 resource server** is an application that accepts and validates them to protect an API. In this lesson, the gateway and Orders are both resource servers. Neither issues tokens or handles a login form. Clients obtain access tokens separately and send them as `Authorization: Bearer <token>`. A **bearer token** grants access to whoever presents it, so treat its value like a password.

The access token here is a signed **JSON Web Token (JWT)**: a compact string containing a header, a set of statements called **claims**, and a signature. The **issuer** identifies the authorization server that issued it. The **audience** identifies the API the token is intended for. A **scope** is a named permission, such as `orders.read`. The **subject** identifies the caller within that issuer’s identity system. None of these claims should influence a decision until the token has been verified.

The gateway and Orders both accept the audience `orders-api`. That is a choice about the intended recipient, not a synonym for the gateway’s hostname. The gateway fronts the Orders API, and the same token travels through to Orders. A future Billing route should not accept an Orders token just because both tokens come from the same issuer.

```mermaid
flowchart LR
    client["Client"] -->|Bearer token| gateway["Gateway"]
    gateway --> reject["Reject at edge"]
    gateway -->|Verified token and read scope| orders["Orders"]
    orders --> deny["Deny access to order"]
    orders --> allow["Return order"]
```
1. The Client presents a bearer token to the Gateway with its request for order `42`.
2. The Gateway takes the Reject at edge branch if the token is missing or invalid, or if the authenticated caller lacks the read scope. It makes no call to Orders on this branch.
3. The Gateway forwards the request and original bearer token to Orders only after verifying the token and checking the read scope.
4. Orders validates the token and checks the read scope independently. For a caller who passes those checks but does not own order `42`, it takes the Deny access to order branch.
5. Orders takes the Return order branch when its own data confirms the authenticated subject owns the requested order.

For this API, the useful distinction is `401 Unauthorized` versus `403 Forbidden`. Despite its name, `401` means the endpoint did not accept a credential: no token, bad signature, wrong issuer, wrong audience, or an expired token. `403` means the caller authenticated but lacks a required permission. A `403` can come from the gateway’s scope check or from the service’s ownership check. The status alone does not tell you which one ran.

**Key points**
- Verify the token before trusting any claim.
- Check method, path, and scope at the gateway; check resource ownership in the service.
- Use `401` for missing or unacceptable credentials and `403` for insufficient permission.

## Build the Reactive Gateway

Use the **WebFlux** variant of Spring Cloud Gateway. WebFlux is Spring’s reactive HTTP stack: work that waits for network input can complete later without occupying the server thread for the whole wait. The gateway app needs `org.springframework.cloud:spring-cloud-starter-gateway-server-webflux` and `org.springframework.boot:spring-boot-starter-oauth2-resource-server`. Use the Spring Cloud `2026.0.0` dependency management for the gateway starter. Do not add the servlet MVC starter to this gateway app.

The gateway has one **route**, a rule that matches a request and supplies a destination. The route matches the path, but does not decide who can use it. The `SecurityWebFilterChain` supplies that decision. Put the configuration class under the gateway application’s component scan, so Spring discovers it at startup.

Gateway `application.yml`:

```yaml
server:
  port: 8080

spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: ${ORDERS_ISSUER_URI}
          jwk-set-uri: ${ORDERS_JWK_SET_URI}
          audiences:
            - orders-api
  cloud:
    gateway:
      server:
        webflux:
          routes:
            - id: orders
              uri: ${ORDERS_URI}
              predicates:
                - Path=/api/orders/**
              filters:
                - RemoveRequestHeader=X-User-Id
```

`ORDERS_ISSUER_URI` is the issuer identity you expect in `iss`. `ORDERS_JWK_SET_URI` is the HTTPS address from which the gateway obtains the issuer’s public verification keys. A **JSON Web Key Set (JWK Set)** is a document containing keys represented as JSON. Setting the key-set address explicitly avoids needing a metadata lookup to discover that address; it does not turn off issuer validation. Both values come from trusted deployment configuration, never from the unverified token. `ORDERS_URI` is the internal base URI for the service. Because this route does not rewrite the path, Orders receives `/api/orders/42`.

```java
package com.example.gateway;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.reactive.EnableWebFluxSecurity;
import org.springframework.security.config.web.server.ServerHttpSecurity;
import org.springframework.security.web.server.SecurityWebFilterChain;
import org.springframework.security.web.server.context.NoOpServerSecurityContextRepository;

@Configuration(proxyBeanMethods = false)
@EnableWebFluxSecurity
public class GatewaySecurity {

    @Bean
    SecurityWebFilterChain gatewayChain(ServerHttpSecurity http) {
        return http
                .securityContextRepository(
                        NoOpServerSecurityContextRepository.getInstance())
                .csrf(ServerHttpSecurity.CsrfSpec::disable) // Bearer header only.
                .authorizeExchange(exchanges -> exchanges
                        .pathMatchers(HttpMethod.GET, "/api/orders/**")
                        .hasAuthority("SCOPE_orders.read") // A valid token alone is not enough.
                        .anyExchange().denyAll())
                .oauth2ResourceServer(resourceServer ->
                        resourceServer.jwt(Customizer.withDefaults()))
                .build();
    }
}
```

A Spring Security **authority** is a string the authorization rules can test. By default, Spring Security maps scopes in `scope` or `scp` to authorities prefixed with `SCOPE_`. The rule above expects `orders.read` in the token and checks `SCOPE_orders.read` in the application. This distinction matters when you inspect a token or write a test: the issuer does not need to mint a scope named `SCOPE_orders.read`.

The no-op repository prevents the security chain from persisting or loading a caller’s security context across requests. Each request presents its own bearer token. **Cross-site request forgery (CSRF)** is an attack that tricks a browser into making a request with credentials the browser attaches automatically, such as a session cookie. Disabling the CSRF check here assumes the API accepts only explicitly attached bearer credentials. Do not copy that setting into a gateway that also authenticates browser requests with cookies.

```mermaid
flowchart TD
    request["Incoming request"] --> authentication{"Bearer extraction and authentication"}
    authentication -->|Malformed bearer header or rejected JWT| failed["Authentication rejection"]
    authentication -->|Verified JWT or no bearer credential| rule{"GET on Orders path"}
    rule -->|No| closed["Deny by default"]
    rule -->|Yes| scope{"Orders read authority"}
    scope -->|No| denied["Reject request"]
    scope -->|Yes| route["Orders route"]
    route --> header["Remove X-User-Id"]
    header --> forward["Forward bearer token"]
```
1. The Incoming request enters the security chain. If it presents an invalid bearer token, authentication can reject it before the method and path rule shown here runs.
2. GET on Orders path selects the explicit authorization rule for `GET /api/orders/**`. Other methods and paths go to Deny by default, so adding a route does not grant access to it.
3. Orders read authority tests the authenticated caller’s `SCOPE_orders.read`. Without acceptable authentication or the required authority, the chain takes the Reject request branch.
4. With the required authority, the gateway can match the Orders route. The configured path predicate chooses the destination for this request.
5. The route filter takes the Remove X-User-Id step before sending the request. A caller cannot turn that incoming header into a service identity on this route.
6. At Forward bearer token, the gateway sends the original access token to Orders. It does not mint a new one, and the route does not remove `Authorization`.

**Key points**
- Use reactive `SecurityWebFilterChain` rules in the WebFlux gateway.
- Configure issuer, key-set address, and audience explicitly.
- Match method and path, require the appropriate scope, and deny by default.
- Passing the original bearer header does not require a token relay filter.

## Under the Hood

The call to `http.build()` creates a security filter chain, not a connection to Orders and not a token check. At application startup, Spring Boot uses the resource-server JWT properties to configure a `ReactiveJwtDecoder` when you have not supplied one. For this configuration, the decoder implementation is `NimbusReactiveJwtDecoder`. The security configuration wires authentication and authorization into the WebFlux chain. Gateway route definitions are separate: they describe predicates and forwarding filters, not token validators.

No request-specific identity exists at startup. At runtime WebFlux represents each HTTP request and response as a `ServerWebExchange`. The reactive gateway normally runs on Reactor Netty, whose **event-loop threads** handle network events for many connections. Spring Security’s `WebFilterChainProxy` selects a matching `SecurityWebFilterChain` and invokes its filters. These filters surround WebFlux request handling, so they can end the response before a route is selected.

```mermaid
sequenceDiagram
    participant Client as Client
    participant Sec as Security
    participant JWT as Decoder
    participant Route as Gateway
    participant Orders as Orders
    Client->>Sec: GET order with bearer token
    Sec->>Sec: Extract bearer credential
    alt Header yields a bearer credential
        Sec->>JWT: Decode and verify JWT
        JWT-->>Sec: Jwt or error
    else No bearer credential
        Note over Sec: Continue to authorization without an authenticated caller
    else Malformed bearer header
        Note over Sec: Reject before decoding
    end
    alt Token and scope accepted
        Sec->>Route: Continue exchange
        Route->>Orders: Forward request and token
        Orders-->>Route: Return service response
        Route-->>Client: Return HTTP response
    else Missing credential, invalid credential, or insufficient scope
        Sec-->>Client: Return 401 or 403
    else Authentication infrastructure fails
        Sec-->>Client: Fail without forwarding (can return 5xx)
    end
```
1. Client sends the order request and bearer token. Security receives the `ServerWebExchange` before Gateway handles routing.
2. Security uses `AuthenticationWebFilter` and `ServerBearerTokenAuthenticationConverter` to read the bearer credential. The converter produces a `BearerTokenAuthenticationToken`; it is a request to authenticate, not proof of identity. `JwtReactiveAuthenticationManager` passes the raw token to Decoder through `ReactiveJwtDecoder.decode`.
3. Decoder parses the JWT, verifies the signature against the configured issuer’s public keys, and validates the claims. It returns a `Jwt` on success or signals a failure. The authentication manager converts a successful `Jwt` into a `JwtAuthenticationToken` with the token’s authorities.
4. After successful authentication, Security makes the identity available to later filters in Reactor’s per-subscription context. `AuthorizationWebFilter` then checks for `SCOPE_orders.read`. Only if that check passes does the exchange continue to Gateway.
5. Gateway uses `RoutePredicateHandlerMapping` to select the Orders route. `FilteringWebHandler` runs the applicable gateway filters, including the removal of `X-User-Id`. `NettyRoutingFilter` uses the outbound HTTP client to forward the request and bearer token to Orders.
6. Orders independently validates the token, checks the operation permission and evaluates ownership if those checks pass. It returns a service response to Gateway.
7. Gateway writes the upstream response back to Client. The gateway’s successful authorization is permission to forward, not a promise of a `200` from Orders.
8. For this protected endpoint, a missing or invalid credential yields `401`; an authenticated caller lacking the scope receives `403`. An operational decoder failure, such as failure to fetch the JWK Set, can instead surface as a server error. None of these paths forwards the exchange to Orders.

The decoder needs more than a successful signature check. A valid signature says the token came from someone holding the matching private key and that the signed content has not changed. The configured issuer and audience validators check that it came from the identity system you intended and is addressed to the API you protect. Timestamp validation checks `exp` and `nbf` when present, allowing for configured clock skew. An honestly signed token for another API is still the wrong token.

Key selection and verification also have different costs. A JWT header can contain a **key ID**, a hint for choosing a key from the configured issuer’s key set. It is not permission to choose an arbitrary key source. Verification can use cached public key material; it does not require a call to the authorization server for every request. If the needed key is not available locally, verification may need a network fetch. A cold gateway or a key rotation can therefore put the key endpoint on the request’s critical path.

Reactor carries the authenticated identity in its context rather than assuming one thread stays with one request. A request can wait for a key fetch or for Orders without pinning the network event loop for the duration of that wait. Signature verification still consumes CPU. Likewise, putting a blocking HTTP or database call in a gateway security filter can stall other requests sharing the same event-loop thread. Reactive I/O changes how waiting is handled; it does not make work free.

### See It Yourself

Enable these levels temporarily in a local gateway. The security category helps you inspect the request decision, and the gateway handler-mapping category lets you see when a route matches. For a debugger walkthrough, set breakpoints in `JwtReactiveAuthenticationManager.authenticate`, `NimbusReactiveJwtDecoder.decode`, and `NettyRoutingFilter.filter`. Try a rejected token first, then a token with the required scope. The routing breakpoint should fire only on the second request.

```yaml
logging:
  level:
    org.springframework.security: DEBUG
    org.springframework.cloud.gateway.handler.RoutePredicateHandlerMapping: TRACE
```

**Key points**
- Spring builds filters and configures the decoder at startup; it authenticates each request at runtime.
- The decoder checks signature and claims before scope becomes an authorization input.
- Security can complete the exchange before Gateway matches a route or opens an upstream connection.
- Cached keys reduce network dependence, not the CPU cost of verifying signatures.

## Keep the Trust Boundary Intact

A **trust boundary** is where data from a less trusted caller starts influencing decisions in a more trusted component. At the public edge, every incoming header is caller input. Inside the network, the same rule applies unless you can prove who sent the request and what claims that sender is entitled to make.

Here is the failure mode in a servlet-based Orders service. The handler below uses a header as proof of identity. If anything other than the intended gateway can reach that handler and the request gets through its security configuration, the caller can supply `customer-42` directly. The example returns a fixed order so the trust mistake is visible without a repository.

```java
package com.example.orders;

import java.util.Map;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class HeaderTrustedOrdersController {

    @GetMapping("/api/orders/42")
    public Map<String, String> read(
            @RequestHeader("X-User-Id") String claimedSubject) {
        if (!"customer-42".equals(claimedSubject)) { // Caller input is not identity.
            throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        }
        return Map.of("id", "42", "status", "PAID");
    }
}
```

Do not register that controller. In a separate Orders application with `spring-boot-starter-webmvc` and `spring-boot-starter-oauth2-resource-server`, use the servlet `SecurityFilterChain` and take the subject from the verified JWT. Configure Orders with the same `issuer-uri`, `jwk-set-uri`, and `audiences` settings as the gateway, without the gateway route configuration. For this read-only sample, the default CSRF setting does not block the `GET`. `OrdersSecurity` imports `jakarta.servlet.DispatcherType` and places `.dispatcherTypeMatchers(DispatcherType.ERROR).permitAll()` before the Orders request matcher. This lets Spring Boot render the controller's `403` on its internal error dispatch without permitting direct requests to `/error`.

```java
package com.example.orders;

import jakarta.servlet.DispatcherType;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class OrdersSecurity {

    @Bean
    SecurityFilterChain ordersChain(HttpSecurity http) throws Exception {
        return http
                .sessionManagement(session ->
                        session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .authorizeHttpRequests(requests -> requests
                        .dispatcherTypeMatchers(DispatcherType.ERROR).permitAll()
                        .requestMatchers(HttpMethod.GET, "/api/orders/**")
                        .hasAuthority("SCOPE_orders.read") // Enforce even on direct calls.
                        .anyRequest().denyAll())
                .oauth2ResourceServer(resourceServer ->
                        resourceServer.jwt(Customizer.withDefaults()))
                .build();
    }
}
```

```java
package com.example.orders;

import java.util.Map;

import org.springframework.http.HttpStatus;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class VerifiedOrdersController {

    @GetMapping("/api/orders/42")
    public Map<String, String> read(@AuthenticationPrincipal Jwt caller) {
        if (!"customer-42".equals(caller.getSubject())) { // Use the verified subject.
            throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        }
        return Map.of("id", "42", "status", "PAID");
    }
}
```

In a real service, the stored owner would come from an order lookup, and the subject would be interpreted in the namespace of the trusted issuer. The fixed `customer-42` deliberately keeps one distinction in view: `orders.read` authorizes the operation, but the owner check authorizes access to this particular order.

```mermaid
flowchart LR
    public["Public caller"] --> edge["Gateway"]
    edge -->|Original bearer token| service["Orders security"]
    public -.->|Misconfigured direct path| service
    service -->|Valid token and scope| owner["Ownership check"]
    service -->|Missing or invalid token, or insufficient scope| stop["Reject request"]
    owner -->|Subject owns order| data["Order data"]
    owner -->|Subject does not own order| stop
```
1. The Public caller normally reaches the Gateway. The Gateway authenticates the caller and checks the read scope before sending the Original bearer token to Orders security.
2. A Misconfigured direct path can let the Public caller skip the Gateway. That is a network configuration defect, but the request still reaches Orders security before the handler.
3. Orders security takes the Reject request branch for a missing or invalid token or insufficient scope. A forged identity header does not alter this decision.
4. A Valid token and scope lets the handler perform the Ownership check using the verified subject.
5. If Subject owns order, the handler returns Order data.
6. If Subject does not own order, the Ownership check takes the Reject request branch with `403`, even if the Gateway previously approved forwarding.

Keep Orders off the public network and restrict which workloads can connect to it. Service validation is a second check, not a reason to publish its port. Use TLS to protect bearer tokens on the client hop and on the gateway-to-service hop. Strip unused identity headers, and do not log `Authorization` values, raw tokens, or full claim sets. For diagnosis, a request identifier, route identifier, status, and bounded failure category are usually more useful than a credential dump.

Plan for the slow paths. When the issuer rotates signing keys, a gateway instance that has not seen the new key may have to fetch it while handling requests. Rolling out many cold replicas at the same time can concentrate load on that dependency. If the key endpoint goes down, tokens whose keys are already usable from cache may still work; tokens that require an unavailable key cannot be safely accepted. Keep old public keys available while tokens signed with them remain valid, test rotation before a production rollout, and never allow a request through just because key retrieval failed.

Observe failures by stage. A rise in gateway `401` responses after a deployment calls for checking issuer, audience, key retrieval, and clock settings. A rise in Orders `403` responses with stable edge rejections points to service authorization; in this example, the owner check is one possible cause. Measure gateway and service outcomes separately so a rejection at one layer is not attributed to the other.

**Key points**
- Never use a caller-supplied identity header in place of a verified principal.
- Keep Orders private and enforce token, scope, and ownership checks there.
- Treat key rotation, cache misses, and cold starts as production failure cases.
- Separate edge and service outcomes in logs and metrics without recording credentials.

## What Authentication at the Gateway Is NOT

```mermaid
flowchart TD
    issuer["Authorization server"] -->|Issues access token| client["Client"]
    client -->|Presents access token| gateway["Gateway"]
    gateway -->|Forwards accepted token| orders["Orders"]
    gateway -->|All traffic has a cost| capacity["Capacity controls"]
    orders -->|Checks stored owner| decision["Order decision"]
```
1. Authorization server issues an access token to Client. The Gateway in this design does not issue credentials.
2. Client presents the access token to Gateway, which verifies it and checks the operation’s scope.
3. Gateway forwards the accepted token to Orders, which validates it independently.
4. All traffic has a cost at Gateway, including traffic rejected before it reaches Orders. Capacity controls bound that work separately from authentication.
5. Orders checks the stored owner, producing the Order decision independently of the Gateway’s decision to forward.

### Not a Login or Token Exchange

The gateway is a resource server, not the component that signs users in. A missing token produces an API challenge, not a redirect to a login page. It also does not replace an accepted token with a new token for a different API. If your downstream service requires a different audience, forwarding the original token will not satisfy that requirement. Choose a design that obtains a token for the downstream recipient rather than weakening its audience check.

### Not Business Authorization

An edge rule cannot infer ownership from `/api/orders/42`. The ID in the path identifies the requested record, not the identity of its owner. The gateway can reject a caller without `orders.read`; it cannot decide whether the rest of the callers may read order `42`. Putting ownership at the gateway would require importing service data and rules there, creating another copy to keep correct as those rules change.

### Not a Capacity or Revocation Control

A flood of invalid traffic can still consume connection slots, parsing time, and CPU at the edge. A valid token can also be used to send too many requests. Set capacity limits independently of token verification. There is a separate policy question about revocation: local JWT validation does not ask on every request whether an account was just disabled or a permission just removed. If immediate revocation is required, short token lifetimes alone may not be enough; use a design with an explicit revocation check and account for its extra request-time dependency.

**Key points**
- The authorization server issues tokens; the gateway verifies credentials presented to the API.
- A scope grants an operation, not access to every record reached by that operation.
- Bound traffic and design for revocation separately from signature verification.

## Putting It All Together

The end-to-end contract has three parts: the authorization server issues an access token intended for `orders-api`, the gateway verifies the token and enforces the method-and-scope rule, and Orders independently verifies the token and decides whether the subject owns the record. Test each refusal as well as the successful path. A test that only checks a `200` cannot tell you where a missing protection would have rejected a request.

```mermaid
flowchart TD
    request["GET /api/orders/42"] --> token{"Token accepted at gateway"}
    token -->|Missing or invalid| unauthorized["Gateway 401"]
    token -->|Validation infrastructure fails| gatewayerror["Gateway error, no forwarding"]
    token -->|Yes| scope{"Read scope present"}
    scope -->|No| forbidden["Gateway 403"]
    scope -->|Yes| service["Orders validates token and scope"]
    service -->|Invalid token or insufficient scope| serviceauth["Orders 401 or 403"]
    service -->|Validation infrastructure fails| serviceerror["Orders error, no ownership check"]
    service -->|Passes| owner{"Subject is customer-42"}
    owner -->|No| business["Orders 403"]
    owner -->|Yes| success["Orders 200"]
```
1. `GET /api/orders/42` enters the Gateway. Token accepted at gateway checks whether the request has an acceptable credential for this API.
2. A missing or rejected token goes to Gateway 401 without reaching Orders. An accepted token proceeds to Read scope present.
3. Missing `orders.read` produces Gateway 403. With the scope present, the gateway forwards the request to Orders validates token and scope.
4. If the service rejects the credential or scope, the result is Orders 401 or 403. This can reveal mismatched gateway and service validation settings.
5. A pass reaches Subject is customer-42. Another subject receives Orders 403; `customer-42` receives Orders 200 and the order body.

Run the requests with tokens obtained from your test issuer. Set the token variables without committing their values or enabling shell tracing. The wrong-audience token should otherwise be valid, the no-scope token should have the correct audience, and both ownership test tokens should carry `orders.read`. That way, each request changes one condition.

```bash
set +x
GATEWAY_URL=http://localhost:8080

# Missing credential, even with a forged owner header: gateway 401.
curl -sS -i -H 'X-User-Id: customer-42' \
  "$GATEWAY_URL/api/orders/42"

# Correct issuer and signature, but the wrong audience: gateway 401.
curl -sS -i -H "Authorization: Bearer ${WRONG_AUDIENCE_TOKEN}" \
  "$GATEWAY_URL/api/orders/42"

# Correct audience, but no orders.read scope: gateway 403.
curl -sS -i -H "Authorization: Bearer ${NO_READ_SCOPE_TOKEN}" \
  "$GATEWAY_URL/api/orders/42"

# Read scope, but a different subject: Orders 403.
curl -sS -i -H "Authorization: Bearer ${OTHER_READER_TOKEN}" \
  -H 'X-User-Id: customer-42' \
  "$GATEWAY_URL/api/orders/42"

# Read scope and subject customer-42: Orders 200.
curl -sS -i -H "Authorization: Bearer ${OWNER_TOKEN}" \
  "$GATEWAY_URL/api/orders/42"
```

Use the gateway and Orders logs to check that the first three requests never arrive at Orders. The fourth should reach Orders but fail despite the forged header. The fifth should return an order with ID `42` and status `PAID`. In a separate test from a network location allowed to reach Orders directly, repeat the request without a token. It should receive `401` from Orders; do not expose the service publicly to run that check.

Finally, change the rollout test as well as the functional test. Start a gateway with no cached keys, exercise it with a valid token, and then repeat with a token signed by a newly published key. Those requests cover a dependency that warm, steady-state checks can miss. You want early rejection at the edge, an independent decision at the service, and no credential validation path that opens access when verification fails.

**Key points**
- Test missing credentials, wrong audience, missing scope, wrong owner, and success separately.
- Verify where each rejection occurs, not just which status the client receives.
- Test the direct service boundary and exercise signing-key rotation before rollout.
