# OAuth2 Across Services

Maya can open order `4821` in the customer portal. The Order service checks that the order belongs to her, then asks the Billing service for the settled amount. In development, Billing accepts the call because it comes from inside the network.

When Billing starts requiring an OAuth 2.0 access token, the Order team forwards Maya’s token. An access token is a credential presented to an API. Maya’s token was issued for Orders, not Billing, so Billing returns `401 Unauthorized`. That is the right result: receiving a valid token does not make an API its intended recipient.

The team could give Orders its own Billing credential. That would let Billing identify Orders, but not Maya. For a customer-facing request, Billing needs to know both whose invoice is being read and which service is acting for that customer. For an overnight reconciliation job, there is no customer at the keyboard, so a service credential is the right choice.

The team separates the two calls. For Maya’s request, Orders asks the authorization server, the system that issues access tokens, for a new token meant for Billing. For the job, Orders uses a separate machine identity. Billing makes its own authorization decision in both cases.

**OAuth 2.0 across services means issuing and validating a token for each API boundary so the receiving service can tell who the call represents, which API the token is for, and what the caller may do.**

## Decide Whose Authority Crosses the Boundary

An OAuth 2.0 **resource server** is an API that accepts access tokens. In this example, Orders and Billing are both resource servers. Orders is also an OAuth 2.0 **client** when it requests a token from the authorization server. Those roles describe what an application does on a particular connection, not what kind of application it is.

Use three questions to design a downstream call. The **subject** answers “Whose authority does this token represent?” The **audience** answers “Which API may accept it?” A **scope** names a permission the authorization server granted, such as `billing.read`. In the delegated flow, Billing also needs the **actor**: the service exercising the subject’s authority. These are different questions. A token can have the right audience and scope while representing the wrong subject or actor.

```mermaid
flowchart LR
    Portal["Customer portal"] -->|Maya token| Orders["Orders"]
    Orders -->|Exchange request| Issuer["Authorization server"]
    Issuer -->|Delegated token| Orders
    Orders -->|Delegated read| Invoice["Billing invoice API"]
    Job["Reconciliation job"] -->|Client credentials| Issuer
    Issuer -->|Service token| Job
    Job -->|Machine read| Reconcile["Billing reconciliation API"]
```
1. The **Customer portal** sends **Orders** Maya’s token. Its audience is Orders, and it allows reading an order.
2. **Orders** checks Maya’s access to order `4821`, then sends an exchange request to the **Authorization server**. It authenticates as the Orders client and presents Maya’s token as the basis for delegation.
3. The **Authorization server** verifies the request against its exchange policy. It returns a **Delegated token** to **Orders** for Billing, with Maya as subject and Orders as actor.
4. **Orders** uses that token for a delegated read at the **Billing invoice API**. Billing checks the token and verifies that invoice `4821` belongs to Maya.
5. The **Reconciliation job** authenticates to the **Authorization server** using the *client credentials* grant, an OAuth 2.0 flow in which a client requests a token on its own behalf.
6. The **Authorization server** returns a **Service token** for Billing with a reconciliation permission, not a customer identity.
7. The **Reconciliation job** calls the **Billing reconciliation API**. That API authorizes a machine operation; it does not invent a user for the audit trail.

The exchange in this lesson uses OAuth 2.0 Token Exchange, defined by RFC 8693. The authorization server must implement the grant and be configured to allow this particular exchange. RFC 8693 does not say that any authenticated client can turn any valid token into any other token. A sound policy permits the Orders client to exchange an Orders-audience token for a Billing-audience token only when the subject is entitled to the requested operation. A request for more authority than the client or subject may exercise must not succeed on the strength of the request alone.

Some systems intentionally let Orders forward the original token because the issuer issues it for both Orders and Billing. That can be a reasonable design for a small, tightly coupled API surface. The trade-off is that any holder of the original token can present it directly to either API, subject to each API’s checks. Forwarding also gives Billing no new, cryptographically verified evidence that Orders acted for Maya. For this invoice route, those are reasons to issue a new token rather than widen the portal token’s audience.

**Key points**
- Subject, audience, scope, and actor answer different authorization questions.
- Exchange user tokens when Billing needs both the customer and the acting service.
- Use client credentials for work that belongs to a machine, not as a substitute for delegation.

## Wire Orders and Billing

Use separate Spring Boot servlet applications. Both need `spring-boot-starter-webmvc` and `spring-boot-starter-security-oauth2-resource-server`. Orders also needs `spring-boot-starter-restclient`. This example implements the exchange request with `RestClient` so you can see which credential goes where. A production integration can use an OAuth client library or provider integration that supports the same exchange contract.

Before writing Java, agree on the issuer contract. A **JSON Web Token**, or JWT, carries claims: named values such as the subject `sub` and audience `aud`. This example uses JWT access tokens. The issuer signs them so that each API can verify their integrity and origin. Orders expects audience `urn:example:orders` and scope `orders.read`. Billing expects audience `urn:example:billing` and scope `billing.read`. For the delegated token, the issuer puts the stable service identifier `orders-service` in the `sub` field of the `act` claim. That is an explicit issuer policy, not a claim that every RFC 8693 provider emits by default.

```mermaid
flowchart LR
    Incoming["Orders token"] --> Exchange["Billing token exchange"]
    Exchange --> Delegated["Billing token"]
    Delegated --> Client["Billing client"]
    Client --> Rule["Billing invoice rule"]
    Ledger["Invoice ownership"] --> Rule
```
1. The **Orders token**, already verified by Orders, is the input to **Billing token exchange**. Orders calls the exchange only after authorizing the local order read.
2. **Billing token exchange** sends that token and Orders’ own client credentials to the issuer. The returned **Billing token** is a different credential.
3. The **Billing token** goes to the **Billing client**, which attaches it to one outbound request. It is not stored as a default header on a shared client.
4. The **Billing client** calls the **Billing invoice rule** at the destination. Billing verifies the incoming token before applying the rule.
5. **Invoice ownership** supplies the record-level fact the **Billing invoice rule** needs: which subject owns the requested invoice.

In Billing’s `application.yml`, configure the expected issuer and audience. The `issuer-uri` identifies the authorization server; it is not the URL to which clients post token requests.

```yaml
server:
  port: 8082

spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: "https://login.example.com"
          audiences:
            - "urn:example:billing"
```

Billing checks the delegated actor as well as the scope. The controller then checks ownership independently of both. The single invoice is fixture data, not a design for storing ownership in a controller. Its subject identifier, `maya-17`, is meaningful within this issuer. If you accept multiple issuers, don’t treat `sub` by itself as globally unique.

```java
package com.example.billing;

import java.util.Map;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.Authentication;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.util.matcher.RequestMatcher;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@Configuration(proxyBeanMethods = false)
public class BillingSecurity {

    @Bean
    SecurityFilterChain billingSecurityFilterChain(HttpSecurity http) {
        return http
                .authorizeHttpRequests(routes -> routes
                        .dispatcherTypeMatchers(jakarta.servlet.DispatcherType.ERROR).permitAll()
                        .requestMatchers(HttpMethod.GET, "/invoices/{orderId}")
                        .access((authentication, context) ->
                                new org.springframework.security.authorization.AuthorizationDecision(
                                        canReadInvoice(authentication.get())))
                        .anyRequest().denyAll())
                .oauth2ResourceServer(server ->
                        server.jwt(Customizer.withDefaults()))
                .build();
    }

    private static boolean canReadInvoice(Authentication authentication) {
        if (!(authentication instanceof JwtAuthenticationToken token)) {
            return false;
        }
        Object actor = token.getToken().getClaims().get("act");
        return actor instanceof Map<?, ?> claims
                && "orders-service".equals(claims.get("sub"))
                && token.getAuthorities().stream().anyMatch(authority ->
                        "SCOPE_billing.read".equals(authority.getAuthority()));
    }
}

@RestController
class InvoiceController {

    @GetMapping("/invoices/{orderId}")
    InvoiceView invoice(@PathVariable("orderId") long orderId,
                        JwtAuthenticationToken authentication) {
        if (orderId != 4821 || !"maya-17".equals(authentication.getName())) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
        return new InvoiceView(orderId, 4500);
    }
}

record InvoiceView(long orderId, long settledCents) {}
```

The route rule answers “May this actor perform an invoice read on behalf of a user?” The controller answers “May this particular subject read this particular invoice?” Returning `404 Not Found` for someone else’s invoice makes the response indistinguishable from that for a missing invoice. It does not replace the ownership check.

Orders has a different audience and a separate client identity for authenticating at the token endpoint. In this example the issuer supports `client_secret_basic`: the client authenticates with HTTP Basic at that endpoint, over TLS. The `ORDERS_EXCHANGE_CLIENT_SECRET` value is injected at deployment, not committed. `billing.base-url` is an operator-controlled destination, never a value chosen by the customer.

```yaml
server:
  port: 8081

spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: "https://login.example.com"
          audiences:
            - "urn:example:orders"

billing:
  base-url: "https://billing.example.com"
  exchange:
    token-uri: "https://login.example.com/oauth2/token"
    client-id: "orders-service"
    client-secret: "${ORDERS_EXCHANGE_CLIENT_SECRET}"
```

A tempting implementation accepts Maya’s token and forwards it without making an explicit authorization decision about Billing. The following Java method is valid HTTP client code, but it implements the wrong security contract. With the Billing configuration above, the Orders-audience token fails authentication and the HTTP call returns `401`.

```java
package com.example.orders;

import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.web.client.RestClient;

final class ForwardingBillingClient {

    private final RestClient billing;

    ForwardingBillingClient(RestClient billing) {
        this.billing = billing;
    }

    String readInvoice(long orderId, Jwt ordersToken) {
        return billing.get()
                .uri("/invoices/{orderId}", orderId)
                .headers(headers -> headers.setBearerAuth(
                        ordersToken.getTokenValue())) // Wrong audience.
                .retrieve()
                .body(String.class);
    }
}
```

Instead, send the original token only to the issuer’s token endpoint. The form fields identify the grant, the type of the presented credential, and the requested audience and scope. The Basic credentials identify Orders to the issuer; the `subject_token` identifies the authority being delegated. Neither is the credential Billing should receive.

```java
package com.example.orders;

import java.nio.charset.StandardCharsets;
import java.time.Duration;

import com.fasterxml.jackson.annotation.JsonProperty;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.stereotype.Component;
import org.springframework.util.LinkedMultiValueMap;
import org.springframework.util.MultiValueMap;
import org.springframework.web.client.RestClient;

@Component
final class BillingTokenExchange {

    private static final String ACCESS_TOKEN_TYPE =
            "urn:ietf:params:oauth:token-type:access_token";

    private final RestClient issuer;
    private final String tokenUri;
    private final String basicClientId;
    private final String basicClientSecret;

    BillingTokenExchange(
            RestClient.Builder builder,
            @Value("${billing.exchange.token-uri}") String tokenUri,
            @Value("${billing.exchange.client-id}") String clientId,
            @Value("${billing.exchange.client-secret}") String clientSecret) {
        this.issuer = builder.clone()
                .requestFactory(OutboundTimeouts.requestFactory())
                .build();
        this.tokenUri = tokenUri;
        this.basicClientId = encode(clientId);
        this.basicClientSecret = encode(clientSecret);
    }

    String exchange(Jwt ordersToken) {
        MultiValueMap<String, String> form = new LinkedMultiValueMap<>();
        form.add("grant_type", "urn:ietf:params:oauth:grant-type:token-exchange");
        form.add("subject_token", ordersToken.getTokenValue());
        form.add("subject_token_type", ACCESS_TOKEN_TYPE);
        form.add("requested_token_type", ACCESS_TOKEN_TYPE);
        form.add("audience", "urn:example:billing");
        form.add("scope", "billing.read");

        TokenResponse response = issuer.post()
                .uri(tokenUri)
                .headers(headers -> headers.setBasicAuth(
                        basicClientId, basicClientSecret, StandardCharsets.US_ASCII))
                .contentType(MediaType.APPLICATION_FORM_URLENCODED)
                .body(form)
                .retrieve()
                .body(TokenResponse.class);

        if (response == null || response.accessToken() == null
                || response.accessToken().isBlank()
                || !"Bearer".equalsIgnoreCase(response.tokenType())
                || !ACCESS_TOKEN_TYPE.equals(response.issuedTokenType())) {
            throw new IllegalStateException("Unexpected Billing token response");
        }
        return response.accessToken();
    }

    private static String encode(String value) {
        return java.net.URLEncoder.encode(value, StandardCharsets.UTF_8);
    }

    record TokenResponse(
            @JsonProperty("access_token") String accessToken,
            @JsonProperty("token_type") String tokenType,
            @JsonProperty("issued_token_type") String issuedTokenType) {}
}

final class OutboundTimeouts {

    private OutboundTimeouts() {}

    static SimpleClientHttpRequestFactory requestFactory() {
        var factory = new SimpleClientHttpRequestFactory();
        factory.setConnectTimeout(Duration.ofSeconds(1));
        factory.setReadTimeout(Duration.ofSeconds(2));
        return factory;
    }
}
```

The exchange response checks confirm a usable response shape; they do not authorize the call. Billing must still verify the token itself. The connect and read timeouts are separate limits for each HTTP operation, not a deadline for the entire customer request. With those boundaries in place, Orders can put authorization before the exchange and use the result only on the configured Billing call.

```java
package com.example.orders;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;
import org.springframework.web.server.ResponseStatusException;

@Configuration(proxyBeanMethods = false)
class OrdersSecurity {

    @Bean
    SecurityFilterChain ordersSecurityFilterChain(HttpSecurity http) {
        return http
                .authorizeHttpRequests(routes -> routes
                        .dispatcherTypeMatchers(jakarta.servlet.DispatcherType.ERROR).permitAll()
                        .requestMatchers(HttpMethod.GET, "/orders/{orderId}/invoice")
                        .hasAuthority("SCOPE_orders.read")
                        .anyRequest().denyAll())
                .oauth2ResourceServer(server ->
                        server.jwt(Customizer.withDefaults()))
                .build();
    }
}

@RestController
class OrderInvoiceController {

    private final BillingTokenExchange tokenExchange;
    private final RestClient billing;

    OrderInvoiceController(
            BillingTokenExchange tokenExchange,
            RestClient.Builder builder,
            @Value("${billing.base-url}") String billingBaseUrl) {
        this.tokenExchange = tokenExchange;
        this.billing = builder.clone()
                .requestFactory(OutboundTimeouts.requestFactory())
                .baseUrl(billingBaseUrl)
                .build();
    }

    @GetMapping("/orders/{orderId}/invoice")
    BillingInvoice invoice(@PathVariable("orderId") long orderId,
                           JwtAuthenticationToken authentication) {
        if (orderId != 4821 || !"maya-17".equals(authentication.getName())) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }

        String delegatedToken = tokenExchange.exchange(authentication.getToken());
        BillingInvoice invoice = billing.get()
                .uri("/invoices/{orderId}", orderId)
                .headers(headers -> headers.setBearerAuth(delegatedToken))
                .retrieve()
                .body(BillingInvoice.class);
        if (invoice == null) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY);
        }
        return invoice;
    }
}

record BillingInvoice(long orderId, long settledCents) {}
```

With the issuer set up for this contract and Maya signed in, `GET /orders/4821/invoice` returns a JSON invoice containing `orderId: 4821` and `settledCents: 4500`. The JSON is business data; the delegated token stays in the server-to-server request. The example neither caches issued tokens nor translates all upstream errors. Both choices matter when this route goes into production.

**Key points**
- Configure a distinct expected audience at each resource server.
- Authenticate Orders to the issuer and present Maya’s token as a separate form field.
- Put the exchanged bearer token on the Billing request only.
- Check ownership at the API that owns the record, even when the caller already checked it.

## Under the Hood

Start with `.oauth2ResourceServer(server -> server.jwt(...))`. When Spring builds the `SecurityFilterChain`, that configuration adds a `BearerTokenAuthenticationFilter` to the chain and sets up JWT authentication through a `JwtAuthenticationProvider`. Boot supplies a configured `JwtDecoder` when you use its JWT properties and let its auto-configuration provide the decoder. The decoder is configured to verify signatures and validate claims, including the issuer and the audience configured here. Chain construction is startup work; authenticating a request and exchanging a token are not.

A **bearer token** is usable by whoever holds it. By default, the resource server looks for a bearer credential in the `Authorization` header. If none is present, the filter continues without performing bearer authentication. The **JSON Web Key Set**, or JWKS, is the issuer’s set of public verification keys. A decoder configured from the issuer can obtain verification keys through issuer metadata and the JWKS endpoint. That work can be deferred until the decoder is needed; do not infer from a healthy startup that the service already has a usable key. Key material can be reused across requests. Authenticating a JWT does not mean posting it back to the issuer on every request.

```mermaid
sequenceDiagram
    participant P as Portal
    participant O as Orders security
    participant C as Orders controller
    participant I as Issuer
    participant B as Billing
    P->>O: Bearer Orders token
    O->>O: Decode and authorize
    O->>C: Authenticated order request
    C->>C: Check order owner
    C->>I: Client auth and subject token
    I-->>C: Delegated Billing token
    C->>B: Bearer Billing token
    B->>B: Verify actor and owner
    B-->>C: Invoice
    C-->>P: Invoice
```
1. **Portal** sends the **Bearer Orders token** to **Orders security** in the request header.
2. **Orders security** decodes the token, verifies it was issued for Orders, and checks `orders.read`.
3. **Orders security** passes the **Authenticated order request** down the filter chain. Spring MVC invokes the **Orders controller** with the authenticated principal.
4. The **Orders controller** checks the order owner so an unrelated request cannot trigger an exchange.
5. The **Orders controller**, through `BillingTokenExchange`, sends **Client auth and subject token** to **Issuer**. Client authentication and the subject token serve separate purposes.
6. **Issuer** checks the client, subject credential, and exchange policy, then signs and returns the **Delegated Billing token**.
7. The **Orders controller** sends the **Bearer Billing token** to **Billing**, which treats it as a new inbound credential.
8. **Billing** verifies the JWT and checks its audience, scope, and actor. Its controller then verifies the invoice owner against the subject.
9. **Billing** returns the **Invoice** to the **Orders controller**, not to the portal directly.
10. The **Orders controller** returns the **Invoice** to **Portal** without exposing either the exchange response or the delegated credential.

On the incoming path, `FilterChainProxy` selects a matching `SecurityFilterChain` for the servlet request. `BearerTokenAuthenticationFilter` uses `DefaultBearerTokenResolver` by default to obtain the token and makes a `BearerTokenAuthenticationToken` for authentication. The token in that object is a credential, not yet an authenticated identity. A `ProviderManager` dispatches authentication to `JwtAuthenticationProvider`, whose `authenticate` method invokes `JwtDecoder.decode`. In the usual Nimbus-based configuration, `NimbusJwtDecoder` verifies the JWT and runs claim validation. An acceptable signature alone is insufficient: a correctly signed token for the wrong API still fails the audience check.

The provider uses `JwtAuthenticationConverter` to produce a `JwtAuthenticationToken`. With the default converter, `sub` supplies the authentication name, and `JwtGrantedAuthoritiesConverter` maps a scope such as `orders.read` to an authority named `SCOPE_orders.read`. A Spring Security **authority** is a string used by an authorization rule. The JWT claims remain available separately: the `act` map does not automatically become an authority or replace the subject. That is why the Billing rule reads the actor explicitly.

The filter puts the authenticated object into a `SecurityContext`, which `SecurityContextHolder` exposes to the current servlet request thread. `AuthorizationFilter` applies the rule for the request before Spring MVC reaches the controller. An invalid JWT, including one with the wrong audience, is rejected with `401`. An operational failure, such as being unable to fetch verification keys, need not produce `401`. If the token authenticates but the route rule denies it, the response is `403 Forbidden`. The security context is cleared at the end of request processing; it is not a durable session for this flow, and it does not cross an HTTP connection.

At runtime the Orders controller makes two sequential blocking HTTP calls. `RestClient` uses the configured request factory to send form-encoded data to the issuer, then makes a separate request to Billing. The issuer decides whether to mint a token based on its own policy. Spring’s resource server support does not perform that exchange, copy the inbound token, or automatically attach the new token to another call. In this example, the same Orders request thread waits first for the issuer and then for Billing. Billing processes the second request on its own server thread with its own security context. That separation is why the token, not the Orders thread or its principal object, carries the authority across the boundary.

### See It Yourself

In a local environment, enable Spring Security filter-chain tracing on both services:

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
```

Put breakpoints in `BearerTokenAuthenticationFilter.doFilterInternal`, `JwtAuthenticationProvider.authenticate`, and `BillingSecurity.canReadInvoice`. Send a valid Orders token directly to Billing. You should reach JWT authentication but not the invoice policy because the audience fails. Then make the request through Orders with exchange enabled. Billing should reach `canReadInvoice`; inspect the audience, the scope authority, and the actor claim without copying the raw token into logs. Disable the extra tracing when finished.

**Key points**
- Startup builds a security chain; runtime supplies the credential and evaluates the route.
- JWT decoding validates the token; conversion makes the authenticated principal and authorities.
- Issuer key retrieval and token exchange are different network operations.
- The security context does not travel to Billing; the delegated token does.

## Operate the Exchange Under Load

A cold exchange adds a network round trip and token issuance to every invoice read. If the token endpoint slows down, more Orders requests wait at the exchange step. Billing can remain fast and healthy while the portal stalls. Shorter timeouts put a bound on individual waits, but they cannot make the issuer serve more requests. Size issuer capacity for exchange traffic and give the entire route a deadline that accounts for both downstream calls.

A **bulkhead** is a limit that prevents one dependency from consuming all request capacity. Bound how many exchanges Orders can have in flight and avoid an unbounded queue. Count exchange latency, Billing latency, and requests rejected by that limit separately. Otherwise an overloaded issuer can look like a slow Billing deployment. The simple HTTP request factory in the example keeps the mechanics visible; for sustained traffic, decide on connection reuse and explicit concurrency limits rather than assuming that request timeouts also bound the number of active calls.

```mermaid
flowchart TD
    Call["Invoice request"] --> Lookup["Find matching token"]
    Lookup -->|Usable| Send["Call Billing"]
    Lookup -->|Missing or expiring| Limit["Exchange capacity"]
    Limit -->|Capacity available| Exchange["Call issuer"]
    Limit -->|No capacity| Fail["Fail request"]
    Exchange -->|Token issued| Send
    Exchange -->|Denied or unavailable| Fail
```
1. The **Invoice request** reaches **Find matching token** only after Orders authenticates Maya and checks order ownership.
2. If a **Usable** cached token matches the full authorization context and has enough lifetime left, **Find matching token** takes the **Call Billing** path without contacting the issuer.
3. If the token is **Missing or expiring**, **Find matching token** goes to **Exchange capacity** rather than starting unlimited concurrent exchanges.
4. With **Capacity available**, **Exchange capacity** lets the request **Call issuer**. With **No capacity**, it takes the **Fail request** path rather than allowing the wait to grow indefinitely.
5. If the issuer returns **Token issued**, **Call issuer** passes the delegated credential to **Call Billing**. If the exchange is **Denied or unavailable**, it goes to **Fail request**. No branch substitutes a machine credential for the user.

That diagram shows an optional production optimization, not a feature of the sample. Begin without a cache if the expected traffic and issuer capacity allow it. If you add one, key entries by the source credential identity, exchange client, target audience, and requested scopes. For this design, a digest of the original token can distinguish two source credentials for Maya without storing the original token as a cache key. A cache keyed only by `sub` can reuse a token from a different login with a different set of permissions. Include any other exchange inputs that affect policy. Keep the cache bounded and never return a token past either credential’s usable lifetime. Honor any requirement to reevaluate delegation sooner.

Repeated misses for the same key can turn one expiring token into many concurrent exchanges. You can have those requests share one in-flight exchange for that exact key, but cap how long they wait and remove the in-flight entry when the exchange fails. The cache itself holds bearer credentials, so protect it as you would protect the tokens. A shared cache widens access to those credentials and introduces another network dependency. Prefer the simpler choice until measurements justify the extra work.

Treat rejection and unavailability differently. A denial because Orders is not allowed to request `billing.read` is not a retry condition. An expired Billing token obtained from a cache may justify discarding that entry and trying one fresh exchange if the original token is still valid and the deadline allows it. Do not re-exchange every time Billing returns `401`: a wrong audience or an invalid signature will stay wrong, and a retry per failed request can overload the issuer. If the issuer is unavailable and the customer credential was accepted by Orders, report a dependency failure, not an instruction for the customer to log in again.

Monitor verification-key rotation separately from token endpoint errors. Warm instances with a usable cached verification key may keep accepting existing tokens during an issuer outage. An instance that needs keys or sees a token signed with a key it does not know can fail authentication during the same outage. Plan signing-key overlap around token lifetime and key-cache behavior, and verify rotation with a canary before withdrawing an old key. Log the dependency, decision category, and correlation ID; never log `Authorization`, client secrets, token form bodies, or token responses.

**Key points**
- An exchange is a blocking dependency call on the customer request path.
- Bound exchange concurrency and waiting before adding retries or a cache.
- Reuse delegated tokens only within an equivalent authorization context and valid lifetime.
- Separate issuer unavailability, exchange denial, and Billing authorization failure in telemetry.

## What OAuth2 Across Services Is NOT

```mermaid
flowchart LR
    Edge["Gateway permits request"] --> Verify["Billing verifies token"]
    Network["Internal network"] --> Verify
    Verify --> Scope["Scope and actor check"]
    Scope --> Owner["Invoice owner check"]
```
1. **Gateway permits request** describes a decision at the edge. It still leads to **Billing verifies token**, because the gateway is not making Billing’s decision about the credential on this call.
2. An **Internal network** may restrict who can connect. It still leads to **Billing verifies token**, because network location does not establish the subject, audience, or scope.
3. After **Billing verifies token**, the **Scope and actor check** decides whether this delegated route accepts the authority and the acting service.
4. Passing the **Scope and actor check** leads to the **Invoice owner check**. Only the record owner check determines whether this subject may see invoice `4821`.

### Not Authentication Once at the Gateway

The edge can reject invalid customer requests early. It cannot confer Billing authority by forwarding `X-User-Id: maya-17`. An ordinary header is request data, not a claim Billing has verified. Even if your gateway removes customer-supplied identity headers, Billing must still know which callers can reach it and what credential they present. Token validation in Billing keeps the decision attached to the destination rather than to assumptions about the route a packet took.

### Not Network Identity in Place of Delegation

Mutual TLS, or mTLS, authenticates both ends of a TLS connection. It can establish that Billing’s immediate peer is Orders, but it does not by itself establish that Maya requested the action. Conversely, an ordinary bearer token does not prove that its presenter is the service named in `act`; it proves that the issuer signed that assertion, and whoever holds the token can present it. Use TLS for the transport. If the threat model requires proof that the presenter holds a particular key, use a sender-constrained token design, in which the resource server also verifies possession of the bound key.

### Not Permission to Read Every Record

`billing.read` describes an allowed operation, not a list of all invoices Maya owns. Adding the order number to a scope name for every invoice is usually the wrong place to maintain mutable ownership. Keep the record check close to the data. The Billing controller’s `404` for an unowned invoice is an intentional resource decision; it is different from `403` for a token whose actor or scope cannot use the route at all.

**Key points**
- The gateway can screen requests; Billing still authorizes the request it receives.
- Transport identity and delegated user authority are not interchangeable.
- A valid, scoped token does not replace record-level authorization.

## Putting It All Together

Follow order `4821` through the complete flow. The portal supplies Maya’s Orders token. Orders validates it and checks the order’s owner. The issuer authenticates Orders, evaluates delegation, and issues a separate Billing token. Billing validates that token, checks the actor and scope, and applies its own ownership rule. In production the three decisions belong to different components: Orders owns order access, the issuer owns credential issuance, and Billing owns invoice access.

```mermaid
flowchart TD
    Token["Token for Billing"] -->|Invalid or wrong audience| Unauthorized["401 Unauthorized"]
    Token -->|Valid| Policy["Check scope and actor"]
    Policy -->|Denied| Forbidden["403 Forbidden"]
    Policy -->|Allowed| Owner["Check invoice ownership"]
    Owner -->|Missing or not owned| Missing["404 Not Found"]
    Owner -->|Owned by subject| Success["200 OK"]
```
1. **Token for Billing** is the presented credential, not a guarantee that Billing accepts it. An invalid JWT or a token with the wrong audience ends at **401 Unauthorized**. A valid token proceeds to **Check scope and actor**.
2. **Check scope and actor** sends a denied call to **403 Forbidden**. A token that includes `billing.read` and the expected Orders actor proceeds to **Check invoice ownership**.
3. **Check invoice ownership** sends a missing or unowned invoice to **404 Not Found**. If the verified subject owns the record, **200 OK** carries the invoice body.

Prove those distinctions at Billing’s HTTP boundary. Use TLS URLs in your test environment and populate these environment variables with short-lived tokens from a test issuer. For the ownership test, use an issuer-generated fixture token with a different subject but a valid Billing audience, scope, and actor. Editing a JWT payload without re-signing it invalidates the signature and can also make the token malformed. Rejection of that token does not exercise the ownership check.

```bash
curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' \
  --header "Authorization: Bearer ${ORDERS_ACCESS_TOKEN}" \
  https://billing.example.com/invoices/4821 # 401: wrong audience

curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' \
  --header "Authorization: Bearer ${BILLING_TOKEN_WITHOUT_ACTOR}" \
  https://billing.example.com/invoices/4821 # 403: delegation rule denies it

curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' \
  --header "Authorization: Bearer ${OTHER_SUBJECT_BILLING_TOKEN}" \
  https://billing.example.com/invoices/4821 # 404: a different owner

curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' \
  --header "Authorization: Bearer ${ORDERS_ACCESS_TOKEN}" \
  https://orders.example.com/orders/4821/invoice # 200: exchange and read
```

The first three probes address Billing directly, so an edge policy cannot mask a failing resource-server rule. The fourth proves the complete route, including client authentication and exchange. Add a separate dependency-failure check: make the test issuer unavailable to the exchange client and confirm that Orders does not call Billing with the original token or with a machine token. Run shell probes only in a controlled environment; real bearer values can be visible to local process inspection.

For reconciliation, provision a different client and a different Billing route. Give that route a reconciliation scope, not `billing.read`, and authorize the expected machine identity under a documented issuer contract. The sample intentionally denies that route. Keeping it separate means a credential intended to reconcile settlements cannot silently become a credential for reading a particular customer’s invoice.

**Key points**
- Test wrong audience, denied delegation, and wrong owner as distinct failures.
- Exercise a real token exchange as well as Billing’s local authorization rules.
- On exchange failure, do not forward the original credential or change whose authority the call represents.
