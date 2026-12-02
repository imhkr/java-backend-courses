# Securing Microservice Calls

At checkout, `orders` asks `inventory` whether a warehouse has eight units of `SKU-42`. In development, the call works because `inventory` accepts any request on the private network. In production, a reporting job on that same network discovers the endpoint and can make the same call.

You require callers to present a credential. The first implementation copies the shopper’s credential from the incoming request to the outgoing request. Browser checkouts still work, but a scheduled order replay fails: there is no shopper credential to copy. Worse, `inventory` cannot tell whether a valid credential represents the shopper or the service responsible for the call.

Instead, `orders` obtains an access token, a credential issued by a trusted authorization server for access to an API. It uses the OAuth 2.0 client credentials grant, in which a service authenticates as itself rather than acting as a user. `inventory` checks the token’s audience, which names the intended recipient, and its scope, which describes the access granted.

Now a checkout and a scheduled replay use the same service identity. The reporting job may have a valid token of its own, but a token meant for another API or lacking permission to read availability no longer opens the endpoint.

**Microservice call security makes the receiving service verify who is calling, whether the credential is meant for it, and whether the caller may perform the requested operation.**

## Decide Whose Authority the Call Uses

Start with the business question: if nobody were signed in, should `orders` still be allowed to read availability? For a scheduled replay, the answer is yes. The caller is the `orders` workload, meaning the running application, and the permission belongs to that workload. This is a service-to-service call even when a shopper’s action triggered it.

That does not give `orders` permission to fulfill every request a shopper sends. `orders` still checks whether the shopper may act on the order. `inventory` then decides whether the calling workload may read availability. The two decisions protect different resources. If `inventory` must itself decide whether a particular shopper may see stock at a restricted warehouse, a workload token alone does not answer that question. That operation needs a separately designed way to convey and verify user authority.

The authorization server authenticates clients and issues tokens. In this lesson, it issues a signed JSON Web Token, or JWT, whose claims are named fields. The receiving API is an OAuth 2.0 resource server: it accepts access tokens and enforces the permissions they convey. `inventory` expects the issuer, the token’s `iss` claim, to identify its configured authorization server. It expects the `aud` claim to include `inventory-api` and the granted scope to include `inventory.read`.

The authorization server must grant that audience and scope only to eligible clients. In this design, `inventory` trusts that issuance policy rather than maintaining a second list of OAuth client IDs. If another client is granted `inventory.read` for `inventory-api`, it can call this endpoint too. If the requirement is “only `orders`,” enforce that in issuance policy or add a documented caller-identity check using a claim your issuer guarantees. Do not guess that `sub`, the token’s subject, always contains the OAuth client ID.

```mermaid
sequenceDiagram
    participant U as Shopper
    participant O as Orders
    participant A as Issuer
    participant I as Inventory
    U->>O: Request checkout
    O->>A: Authenticate as Orders
    A-->>O: Issue Inventory token
    O->>I: Read stock with token
    I-->>O: Return availability
```
1. **Shopper** requests checkout from **Orders**, which checks the shopper’s authority over the order.
2. **Orders** authenticates to **Issuer** as an OAuth client when it needs a service token. It does not send the shopper’s credential.
3. **Issuer** returns a token for **Inventory** with the access it has granted to **Orders**.
4. **Orders** sends that token to **Inventory**, which validates it and checks the required permission before reading stock.
5. **Inventory** returns availability to **Orders**. The result answers a stock question, not whether **Shopper** may place the order.

**Key points**
- Workload authority and user authority are separate decisions, even on the same request path.
- The issuer identifies who issued the token, the audience identifies its recipient, and the scope describes the granted access.
- A granted scope is only as restrictive as the policy that controls who receives it.

## Implement Both Sides of the Call

Use two applications with independent configuration. `orders` needs Spring Boot’s `spring-boot-starter-restclient` and `spring-boot-starter-security-oauth2-client`. If it also serves checkout over MVC, it needs `spring-boot-starter-webmvc`. `inventory` needs `spring-boot-starter-webmvc` and `spring-boot-starter-security-oauth2-resource-server`. Use HTTPS for the token endpoint and the API.

Register `orders-service` at the authorization server as a client allowed to use the client credentials grant with `client_secret_basic`. That authentication method sends the client ID and secret using HTTP Basic at the token endpoint, not at `inventory`. Configure the authorization server to issue an access token with `inventory-api` in `aud` and `inventory.read` in the scope. Requesting a scope in Spring does not configure the issuer’s audience. The mapping from this client and scope to an audience is part of the issuer’s configuration.

In `orders`, put the following in `application.yml`. The registration ID `inventory` is a local Spring name for the client configuration. It is not the OAuth client ID or the audience.

```yaml
services:
  inventory:
    base-url: https://inventory.example.internal

spring:
  security:
    oauth2:
      client:
        registration:
          inventory:
            provider: company
            client-id: orders-service
            client-secret: ${ORDERS_OAUTH_CLIENT_SECRET}
            client-authentication-method: client_secret_basic
            authorization-grant-type: client_credentials
            scope:
              - inventory.read
        provider:
          company:
            token-uri: https://auth.example.internal/oauth2/token
```

At the outgoing call boundary, use an authorized client manager. In Spring Security, an authorized client associates a client registration with a principal name and an access token. Here, the principal name is a local cache key, not a new user identity and not the identity sent to the issuer. A fixed application principal lets requests from different shoppers and scheduled jobs reuse the same token in one application instance.

```java
package com.example.orders;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.oauth2.client.AuthorizedClientServiceOAuth2AuthorizedClientManager;
import org.springframework.security.oauth2.client.InMemoryOAuth2AuthorizedClientService;
import org.springframework.security.oauth2.client.OAuth2AuthorizedClientManager;
import org.springframework.security.oauth2.client.OAuth2AuthorizedClientProviderBuilder;
import org.springframework.security.oauth2.client.registration.ClientRegistrationRepository;
import org.springframework.security.oauth2.client.web.client.OAuth2ClientHttpRequestInterceptor;
import org.springframework.security.oauth2.client.web.client.RequestAttributePrincipalResolver;
import org.springframework.web.client.RestClient;

@Configuration(proxyBeanMethods = false)
public class InventoryClientConfiguration {

    @Bean
    public RestClient inventoryRestClient(
            RestClient.Builder builder,
            ClientRegistrationRepository registrations,
            @Value("${services.inventory.base-url}") String baseUrl) {
        var authorizedClients = new InMemoryOAuth2AuthorizedClientService(registrations);
        var manager = new AuthorizedClientServiceOAuth2AuthorizedClientManager(
                registrations, authorizedClients);
        manager.setAuthorizedClientProvider(
                OAuth2AuthorizedClientProviderBuilder.builder().clientCredentials().build());

        var interceptor = new OAuth2ClientHttpRequestInterceptor(manager);
        interceptor.setPrincipalResolver(new RequestAttributePrincipalResolver());
        interceptor.setAuthorizationFailureHandler(
                OAuth2ClientHttpRequestInterceptor.authorizationFailureHandler(authorizedClients));

        return builder.baseUrl(baseUrl)
                .requestInterceptor(interceptor)
                .build();
    }
}
```

Use a dedicated `RestClient` for the downstream service. The interceptor attaches a bearer token, a credential the receiver accepts from whoever presents it, to the request. Keep the destination under application control. A base URL supplies the default destination; it does not prevent another call site from supplying an absolute URL. This wrapper exposes only a SKU and a warehouse identifier, not an arbitrary destination.

```java
package com.example.orders;

import java.util.Objects;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

import static org.springframework.security.oauth2.client.web.client.RequestAttributeClientRegistrationIdResolver.clientRegistrationId;
import static org.springframework.security.oauth2.client.web.client.RequestAttributePrincipalResolver.principal;

@Component
public class InventoryClient {

    private final RestClient client;

    public InventoryClient(@Qualifier("inventoryRestClient") RestClient client) {
        this.client = client;
    }

    public Availability availability(String sku, String warehouse) {
        return Objects.requireNonNull(client.get()
                .uri("/internal/availability?sku={sku}&warehouse={warehouse}", sku, warehouse)
                .attributes(clientRegistrationId("inventory"))
                .attributes(principal("orders-workload")) // Share across users and jobs.
                .retrieve()
                .body(Availability.class), "Inventory response is empty");
    }

    public record Availability(String sku, String warehouse, int available) {}
}
```

In `inventory`, configure the expected issuer and audience in its own `application.yml`. The issuer value must match the token’s `iss` exactly. The JWK set is the set of public keys published by the issuer for verifying token signatures. Supplying its URL directly, alongside the issuer, avoids needing issuer metadata discovery to locate the keys; it does not eliminate the need to fetch keys when validation requires them.

```yaml
spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: https://auth.example.internal
          jwk-set-uri: https://auth.example.internal/oauth2/jwks
          audiences:
            - inventory-api
```

The filter chain enforces authentication and request authorization before the controller. Spring Security’s default JWT authority conversion gives scopes a `SCOPE_` prefix, so `inventory.read` becomes `SCOPE_inventory.read`. All other routes are denied in this minimal application; add an explicit rule or a separately designed filter chain if you need other routes. `STATELESS` tells Spring Security not to use an HTTP session to obtain or store the security context.

```java
package com.example.inventory;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class InventorySecurityConfiguration {

    @Bean
    public SecurityFilterChain inventorySecurity(HttpSecurity http) {
        return http
                .sessionManagement(session ->
                        session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .authorizeHttpRequests(requests -> requests
                        .requestMatchers(HttpMethod.GET, "/internal/availability")
                        .hasAuthority("SCOPE_inventory.read") // A valid token alone is not enough.
                        .anyRequest().denyAll())
                .oauth2ResourceServer(oauth2 -> oauth2.jwt(Customizer.withDefaults()))
                .build();
    }
}
```

This controller uses a fixed stock fixture to keep the example focused on the call. Replace it with your inventory query, not with logic that trusts a caller-supplied identity header. The response shape matches the `Availability` record on the client without sharing Java types between the two deployments.

```java
package com.example.inventory;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class AvailabilityController {

    @GetMapping("/internal/availability")
    public Availability availability(
            @RequestParam("sku") String sku,
            @RequestParam("warehouse") String warehouse) {
        int available = "SKU-42".equals(sku) && "WH-1".equals(warehouse) ? 8 : 0;
        return new Availability(sku, warehouse, available);
    }

    public record Availability(String sku, String warehouse, int available) {}
}
```

```mermaid
flowchart LR
    Call["Availability call"] --> Token["Service token"]
    Token --> Valid{"Valid for Inventory?"}
    Valid -->|missing or invalid token| Unauthorized["401"]
    Valid -->|verification infrastructure failure| VerificationError["Server error"]
    Valid -->|yes| Scope{"Can read inventory?"}
    Scope -->|no| Forbidden["403"]
    Scope -->|yes| Stock["Availability controller"]
```
1. **Availability call** starts in `orders` with a SKU and warehouse and uses the dedicated client to obtain **Service token**.
2. **Service token** goes in the `Authorization: Bearer` header of the HTTPS request.
3. **Valid for Inventory?** checks the credential, including the signature, issuer, time constraints, and audience. **401** is the authentication failure response when the credential is invalid or when a required credential is missing.
4. **Can read inventory?** checks the authority required by the route. A successfully authenticated caller without it receives **403**.
5. **Availability controller** runs only after both checks pass. It returns stock data, not a token or authorization result.

**Key points**
- Configure client authentication and token issuance separately from resource-server validation.
- Use a fixed local principal with a workload token so token reuse does not depend on the current user.
- Check the audience during authentication and require the scope at the endpoint.

## Under the Hood

There are two independent paths: getting a credential on the caller and validating it on the receiver. The issuer participates when the caller obtains a token. It does not receive a validation request for every JWT that `inventory` accepts.

### Startup: Build the Objects That Enforce the Contract

In `orders`, Boot binds `spring.security.oauth2.client` settings and exposes a `ClientRegistrationRepository`. A `ClientRegistration` holds the client’s configuration: registration ID, OAuth client ID, grant, requested scopes, and token endpoint, among other settings. At startup, your configuration builds a `RestClient` with an `OAuth2ClientHttpRequestInterceptor`, an `AuthorizedClientServiceOAuth2AuthorizedClientManager`, and an `InMemoryOAuth2AuthorizedClientService`. Building those objects does not obtain a token.

The client registrations and the authorized clients are different data. A registration describes how to ask for a token. An authorized client holds the result of authorization, including the access token and its expiry. The in-memory service uses a concurrent map keyed by registration ID and principal name. An application restart starts with an empty map. Another replica has its own map.

In `inventory`, Boot uses the JWT settings to supply a `JwtDecoder` when you have not defined your own. The `SecurityFilterChain` configures bearer-token authentication and the route rule. With the direct JWK set URL, building the chain does not require issuer metadata discovery. The decoder needs issuer public keys to verify signatures, however, and the first validation may need to fetch them.

### Runtime: Follow One Call and One Reuse

```mermaid
sequenceDiagram
    participant O as Orders
    participant M as Token manager
    participant C as Local cache
    participant A as Issuer
    participant I as Inventory
    O->>M: Authorize Inventory client
    M->>C: Load by client and principal
    C-->>M: Return entry or miss
    alt No usable token
        M->>A: POST client credentials grant
        A-->>M: Return access token
        M->>C: Save authorized client
    end
    M-->>O: Return authorized client
    O->>I: GET with bearer token
    I-->>O: Return stock or reject
```
1. **Orders** calls **Token manager** through the interceptor. The interceptor resolves the registration and application principal from the request attributes.
2. **Token manager** asks **Local cache** for the entry for `inventory` and `orders-workload`. **Local cache** returns the saved entry or reports a miss.
3. With no usable token, **Token manager** uses its client credentials provider to send a token request to **Issuer**. **Issuer** authenticates the client, applies its issuance policy, and returns the access token.
4. **Token manager** saves the resulting authorized client in **Local cache**. With a usable entry, it skips both the issuer request and the save.
5. **Token manager** returns an authorized client to **Orders**. The interceptor uses its token to set the bearer header.
6. **Orders** sends the stock request to **Inventory**. **Inventory** authenticates the token, checks the route’s authority, and returns either the controller’s stock response or a rejection.

On the caller, `OAuth2ClientHttpRequestInterceptor` runs as part of synchronous `RestClient` execution. The manager’s client credentials provider, `ClientCredentialsOAuth2AuthorizedClientProvider`, checks expiry with a clock-skew allowance: it treats the token as unusable shortly before its stated expiry. If it needs a token, `RestClientClientCredentialsTokenResponseClient` performs the token request. The grant is sent as `grant_type=client_credentials` along with the configured scope request. The client secret goes to the token endpoint as configured, and never needs to go to `inventory`. On successful authorization, the manager saves the authorized client. Obtaining a replacement means making another client credentials request, not relying on a refresh token.

On a cache miss, the caller’s thread waits for the issuer before it can even start the inventory request. On a hit, it skips that network wait but still waits for `inventory`. In an MVC checkout the blocked thread is the request thread; in a scheduled replay it is the thread executing the job. A concurrent map protects concurrent storage operations. It does not, by itself, serialize the entire load, token request, and save sequence for one key.

### Runtime: Validate Before Reaching MVC

On the receiver’s servlet thread, `BearerTokenAuthenticationFilter` extracts the token from the request and passes a `BearerTokenAuthenticationToken` into authentication. `JwtAuthenticationProvider` calls the `JwtDecoder`. With the configuration shown, `NimbusJwtDecoder` parses the JWT, verifies its signature with the issuer’s public key, and applies token validators, including the configured issuer and audience checks. Validating timestamps keeps an expired token or one not yet valid outside the accepted time window, subject to the configured tolerance. Signature verification establishes that a trusted key signed the claims; the validators establish that those claims meet this API’s contract.

If validation succeeds, `JwtAuthenticationConverter` turns the JWT into a `JwtAuthenticationToken`. Its default scope conversion maps `inventory.read` to `SCOPE_inventory.read`. The bearer filter puts the successful authentication in the request’s security context. `AuthorizationFilter` evaluates the request rule using that authentication. A valid token without the authority fails there; a valid token with the authority reaches MVC and invokes `AvailabilityController`.

The receiver still parses and validates each bearer token even when the caller obtained it from its local cache. The receiver can reuse cached public keys; that key cache is not a cache of authorization decisions, and `STATELESS` does not disable it. A key miss may add a network dependency to the receiving path. Requests signed with keys already available to the decoder do not need a token validation round trip to the issuer.

### See It Yourself

Set debugger breakpoints in `OAuth2ClientHttpRequestInterceptor.intercept`, `AuthorizedClientServiceOAuth2AuthorizedClientManager.authorize`, `ClientCredentialsOAuth2AuthorizedClientProvider.authorize`, and `JwtAuthenticationProvider.authenticate`. With a fresh `orders` instance, call availability twice using the same registration and principal before the token nears expiry. On the first request, step into token acquisition. On the second, watch the caller reuse the saved token while the provider on `inventory` still authenticates the request.

For a quick check of the authorization boundary, send a request without a token. Assuming the service is reachable and the request goes directly to the configured chain, expect HTTP `401`. In a test environment, repeat with a token your issuer minted for a different audience, then one for the right audience but without `inventory.read`. Expect `401` and `403`, respectively. Keep tokens out of shell history, shared logs, and screenshots.

```bash
curl --silent --show-error --output /dev/null \
  --write-out 'HTTP %{http_code}\n' \
  'https://inventory.example.internal/internal/availability?sku=SKU-42&warehouse=WH-1'
```

**Key points**
- Startup builds client configuration, token management, and the filter chain; the first outgoing call may need a token.
- The caller caches authorized clients; the receiver caches verification keys and authenticates each request.
- The caller can wait on two network calls on a miss, while the receiver can incur a key fetch during validation.

## Plan for Expiry, Failure, and Load

Token reuse saves a network call on the normal path, but the worst moments are often when it stops helping. After a rolling deployment, replicas start with empty caches. Near token expiry, several request threads may see the same entry as unusable before any thread has saved its replacement. Several replicas can also reach expiry together. These patterns increase traffic to the issuer precisely when requests are already waiting for it.

Set connect and read timeouts on both HTTP paths: the API client and the token endpoint client. A timeout set only on the inventory `RestClient` does not bound the separate token request. Budget for key retrieval on the receiver too. If a checkout has a 900 ms deadline, that is a cap on the whole checkout path, not permission to spend 900 ms on each dependency in succession. Leave room for local work and for sending a response. For the availability read, a timeout should mean “stock could not be verified,” not “zero units.”

Measure token requests and their failures separately from inventory requests. Watch token acquisition latency, requests to the issuer during a rollout, and `401` versus `403` rates at `inventory`. Tag metrics with bounded values such as registration ID or dependency name. Never tag them with an access token, secret, or customer identifier. If measurements show duplicate issuance is a problem, consider coalescing concurrent refresh work per application instance and registration so one thread acquires the replacement while others wait within their deadlines. Do not introduce a shared token store merely to save a modest number of token requests; it adds another dependency and distributes bearer credentials to more infrastructure.

```mermaid
flowchart LR
    Entry["Local token lookup"] --> Usable{"Token usable?"}
    Usable -->|yes| Send["Call Inventory"]
    Usable -->|no| Acquire["Request token"]
    Acquire -->|success| Send
    Acquire -->|failure| Stop["Dependency unavailable"]
    Send --> Response{"Inventory result"}
    Response -->|2xx| Stock["Use availability"]
    Response -->|401| Authn["Authentication failure"]
    Response -->|403| Authz["Permission failure"]
    Response -->|timeout or 5xx| Stop
```
1. **Local token lookup** starts the call. **Token usable?** checks whether the saved credential has enough life left for reuse.
2. A usable token goes straight to **Call Inventory**. Otherwise, **Request token** contacts the issuer. Success continues to **Call Inventory**; failure yields **Dependency unavailable** without sending an unauthenticated inventory request.
3. **Inventory result** with a successful status lets the caller **Use availability**, provided the response has the expected body. In this lesson the successful response is HTTP `200`.
4. A `401` is **Authentication failure**. Inspect the token contract and key health. When the failure handler identifies an invalid token, it can discard the cached authorized client so a later request can get a new one.
5. A `403` is **Permission failure**. For the route shown, inspect the granted scope and the endpoint rule rather than repeating the same request.
6. A timeout or `5xx` leads to **Dependency unavailable**. The business flow handles that separately from a successful response that reports no stock.

The configured interceptor failure handler gives Spring a way to remove an authorized client for applicable OAuth errors. It does not replay the request, and not every `401` will be repaired by a fresh token. A wrong audience generally stays wrong until the issuer configuration changes. A broad retry policy that treats all `401`, `403`, and timeouts alike adds load without addressing the cause. If you retry a transient failure on this read, keep attempts within the original deadline. Do not copy that policy to stock reservation, a write that may have succeeded before its response was lost.

Plan key rotation and client secret rotation separately. When rotating a signing key, publish the new public key before signing tokens with it and keep the old one available while tokens signed with it can still be accepted. When rotating a client secret, account for the token cache: a replica can keep serving requests with an already issued token even though its next token request would fail with the old secret. Verify that the new credential can obtain a token rather than treating successful API calls as proof of rotation.

Local JWT validation also sets a limit on immediate revocation. Turning off the client prevents future issuance; it does not automatically invalidate every access token the client already holds. Set token lifetime according to how long you can tolerate that residual access. If immediate revocation is part of the security requirement, design for it explicitly. Likewise, an issuer outage does not necessarily break every call at once: a caller with a usable JWT and a receiver with its verification key can continue until one of those conditions stops holding.

**Key points**
- Budget separately for token acquisition, API calls, and verification-key retrieval.
- Treat authentication failure, permission failure, and dependency unavailability as different outcomes.
- Validate rotation by obtaining a new token, not by reusing an old one.

## What Microservice Call Security Is NOT

### Not Blind Token Forwarding

Forwarding a shopper’s bearer token does not turn it into a workload credential. The token may name the checkout API as its audience, carry permissions `inventory` does not need, or disappear entirely on the replay path. The following client propagates the incoming header unchanged. It compiles, but it implements neither the workload authorization decision nor a deliberate form of user delegation.

```java
package com.example.orders;

import org.springframework.http.HttpHeaders;
import org.springframework.web.client.RestClient;

public class ForwardingInventoryClient {

    private final RestClient client;

    public ForwardingInventoryClient(RestClient client) {
        this.client = client;
    }

    public InventoryClient.Availability availability(
            String incomingAuthorization, String sku, String warehouse) {
        return client.get()
                .uri("/internal/availability?sku={sku}&warehouse={warehouse}", sku, warehouse)
                .header(HttpHeaders.AUTHORIZATION, incomingAuthorization) // Wrong: copies the shopper credential.
                .retrieve()
                .body(InventoryClient.Availability.class);
    }
}
```

Use the `InventoryClient` with the `inventory` registration and `orders-workload` principal when `orders` acts on its own authority. If downstream user authority is actually required, deliberate delegation may be appropriate: the issuer issues a downstream credential under a policy that defines whose authority it conveys, for what recipient and operation. Do not approximate that policy by accepting a token intended for some other API.

### Not Trusting the Network Address

A private subnet can limit who reaches a service. It cannot show that a request came from the `orders` OAuth client or that it carries `inventory.read`. Another workload that shares network access is still another caller. Keep the network boundary and the API authorization boundary; removing either gives the other more work than it was designed to do.

### Not a Replacement for TLS

A bearer token is usable by someone who obtains it. Transport Layer Security, or TLS, encrypts the connection and lets the client verify the server’s identity. Treat a certificate or hostname verification failure as a connection failure, not as a reason to weaken verification. Mutual TLS adds authentication of the client at the transport layer. Ordinary bearer tokens do not become bound to that connection just because mutual TLS is in use, and authenticating the connection does not by itself grant `inventory.read`.

```mermaid
flowchart LR
    Network["Private network"] --> TLS["Verified TLS connection"]
    TLS --> Identity["Credential for Inventory"]
    Identity --> Rule["Read permission check"]
    Rule --> API["Availability data"]
```
1. **Private network** limits which workloads can reach the endpoint. It does not tell the endpoint which workload is authorized.
2. **Verified TLS connection** protects credential delivery to the intended host.
3. **Credential for Inventory** supplies a token the receiver can verify for this API, rather than a credential copied from checkout.
4. **Read permission check** enforces `inventory.read` for the validated token.
5. **Availability data** is returned only after the request crosses those checks; none of the earlier steps alone grants access.

**Key points**
- Token forwarding is not workload authentication or deliberate user delegation.
- Network isolation reduces reachability; it does not grant API permissions.
- TLS protects the credential in transit; the API still checks its audience and scope.

## Putting It All Together

Deploy the issuer policy and the `inventory` validation contract together. Start with the smallest useful grant: a client credential for `orders`, an access token aimed at `inventory-api`, and the `inventory.read` scope. Let the incoming checkout path and the scheduled replay path call the same typed `InventoryClient`. Keep the token endpoint and API endpoint distinct in configuration, observability, and timeout budgets.

Verify that both callers succeed, then test the boundaries with tokens from a test issuer or signed fixtures that exercise the actual decoder. A controller test that injects an already authenticated principal can test the scope rule, but it cannot prove that the decoder rejects the wrong audience. Test that through the real filter chain with a signed token for a different API. Also test missing tokens, expired tokens, and correctly signed tokens that lack the read scope. The negative cases show which layer protects you when a different workload finds the endpoint.

```mermaid
flowchart LR
    Checkout["Checkout"] --> Client["Inventory client"]
    Replay["Scheduled replay"] --> Client
    Client --> Authn["Validate Inventory token"]
    Authn -->|invalid| Unauthorized["401"]
    Authn -->|valid| Authz["Require read scope"]
    Authz -->|absent| Forbidden["403"]
    Authz -->|present| Success["200 with stock"]
```
1. **Checkout** calls **Inventory client** after checking the shopper’s ability to act on the order.
2. **Scheduled replay** calls the same **Inventory client** without needing a shopper session.
3. **Inventory client** uses the `orders` credential to obtain or reuse a token and presents it to **Validate Inventory token**.
4. **Validate Inventory token** sends missing or invalid credentials to **401**. A valid credential proceeds to **Require read scope**.
5. **Require read scope** returns **403** when the permission is absent. When it is present, the controller returns **200 with stock**.

Run an operational check before calling the rollout done. Warm one replica’s token cache, leave another cold, then make the test issuer temporarily unavailable. The warm replica can keep using its token while it remains usable and the receiver has the verification key. The cold replica cannot obtain a token and should report a dependency failure, not try the endpoint without credentials. Restore the issuer and confirm that the cold path recovers. This checks whether the system behaves as designed when cached credentials stop hiding the issuer dependency.

That is the production contract: the shopper can trigger an operation without lending their identity to every hop, `orders` can explain which credential it used, and `inventory` makes its own access decision.

**Key points**
- Use the same workload client for interactive and scheduled calls when they need the same authority.
- Test invalid credentials with the real decoder, not only preauthenticated controller tests.
- Verify cold and warm behavior during an issuer outage before relying on token reuse.
