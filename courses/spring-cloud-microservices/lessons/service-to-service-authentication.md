# Service-to-Service Authentication

At 09:00, the Orders service starts getting `403 Forbidden` from Inventory. The request still comes from the same deployment, over the same encrypted connection. What changed is the credential: Orders was forwarding the shopper’s access token, and the new checkout flow no longer gives shoppers permission to reserve stock directly.

The right question is not “How do we get the shopper’s token through?” It is “Who is authorized to make this call?” Inventory needs to know that Orders is asking for a reservation. Orders, in turn, must decide whether the shopper may place the order. Those are different decisions, made by different services.

Give Orders its own credential. When Orders needs to reserve stock, it presents that credential to a trusted issuer and obtains a short-lived access token. Inventory accepts the token only if it was issued by that issuer, was meant for Inventory, and grants the reservation permission.

Now a shopper’s permissions can change without breaking the internal call. Equally important, a token issued for an unrelated service cannot reserve stock just because it came from the same issuer. You have made the credential and its permissions explicit instead of inferring them from the network or the original request. Orders authenticates to the issuer; Inventory validates the bearer token without independently verifying that Orders is presenting it.

**Service-to-service authentication establishes which software workload is calling so the receiving service can decide whether that workload may perform the requested operation.**

## Give the Call Its Own Identity

Authentication answers “Who is calling?” Authorization answers “What may that caller do?” A workload is a running application or job. In this lesson, the Orders workload has its own identity, separate from the shopper and from other workloads such as Billing.

OAuth 2.0 calls the application requesting a token the *client*, the token issuer the *authorization server*, and the API accepting a token the *resource server*. With the client credentials grant, Orders authenticates as a client and requests access on its own behalf. No shopper signs in during that exchange. The grant is for confidential clients: applications that can protect a credential, unlike code shipped to a browser.

```mermaid
flowchart LR
    shopper["Shopper"] -->|Places an order| orders["Orders"]
    orders -->|Authenticates as a client| issuer["Authorization server"]
    issuer -->|Issues Inventory token| orders
    orders -->|Presents Inventory token| inventory["Inventory"]
```

1. **Shopper** asks **Orders** to place an order. Orders decides whether the shopper is allowed to do that.
2. **Orders** authenticates to the **Authorization server** with its own client credential, not with the shopper’s token.
3. The **Authorization server** issues an Inventory token to **Orders** only if its policy allows that client to request the permission.
4. **Orders** presents that token to **Inventory**. Inventory makes its own authorization decision before reserving stock.

In this example the access token is a signed JSON Web Token, or JWT. It carries *claims*: named values that the issuer puts in the token. Inventory checks `iss` to identify the issuer, `aud` to confirm it is an intended recipient, and `scope` for the granted operation. It also checks the issuer’s signature and the token’s time limits. Reading the claims without verifying the signature does not authenticate anything.

Treat the issuer policy and the API policy as two halves of the same contract. Configure the authorization server so that the `orders-inventory` client may receive a token with audience `inventory-api` and scope `inventory.reserve`. Do not grant that scope to other clients unless they should also reserve stock. The example checks the permission, not a hardcoded allowlist of client IDs. If you need that additional restriction, agree on an issuer-defined claim that reliably identifies the workload and check it explicitly; do not assume every issuer puts the OAuth client ID in `sub`.

This is a bearer token: any party that obtains it can present it until it expires, subject to the receiver’s checks. HTTPS protects it in transit, not after it has been copied into a log or stolen from process memory. The client secret authenticates Orders to the issuer; it does not accompany the reservation request to Inventory.

**Key points**
- Authenticate the workload separately from the user who initiated the work.
- Audience says where a token belongs; scope says what it permits.
- The issuer controls who receives permissions; the API controls where they apply.

## Wire Orders and Inventory

Use `spring-boot-starter-webmvc` and `spring-boot-starter-security-oauth2-resource-server` in Inventory. In Orders, use `spring-boot-starter-restclient` and `spring-boot-starter-security-oauth2-client`. The Orders configuration below also works in a servlet application. Each `application.yml` belongs to the named service; the files are not meant to be merged. The authorization server is an external prerequisite, with the client and token policy described above.

Inventory needs a trusted issuer URL and an audience. Set both explicitly rather than deciding that any signed token from the issuer is good enough.

```yaml
spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: https://identity.example.com/realms/platform
          audiences:
            - inventory-api
```

Use a `SecurityFilterChain` to declare which requests the service will accept. A filter chain runs before the controller and can reject a request without invoking application code. This example is a bearer-only API: it does not use cookie authentication, and it does not persist an authenticated caller in an HTTP session.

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
public class InventorySecurity {

    @Bean
    SecurityFilterChain inventorySecurityFilterChain(HttpSecurity http) throws Exception {
        return http
                .csrf(csrf -> csrf.disable()) // Bearer-only API, not cookie authentication.
                .sessionManagement(session ->
                        session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .authorizeHttpRequests(requests -> requests
                        .requestMatchers(HttpMethod.POST, "/internal/reservations")
                        .hasAuthority("SCOPE_inventory.reserve") // Require this operation.
                        .anyRequest().denyAll())
                .oauth2ResourceServer(resource ->
                        resource.jwt(Customizer.withDefaults()))
                .build();
    }
}
```

Spring Security represents each permission as a *granted authority*. Its default JWT converter maps values from the `scope` or `scp` claim to authorities prefixed with `SCOPE_`. The rule above therefore needs the issuer to put `inventory.reserve` in a claim the converter recognizes. Disabling cross-site request forgery protection here is specific to the bearer-only design. Do not copy that setting onto a browser-facing API that also accepts cookies as credentials.

For a runnable boundary, use a controller that records reservations in memory. The record contains only an order ID and a SKU, the identifier for the stock item. The map is enough to demonstrate that a rejected call never reaches the write. It is not a stock system: a restart loses the records, replicas do not share them, and it never decrements inventory.

```java
package com.example.inventory;

import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ReservationController {

    private final ConcurrentMap<UUID, ReservationRequest> reservations =
            new ConcurrentHashMap<>();

    @PostMapping("/internal/reservations")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void reserve(@RequestBody ReservationRequest request) {
        reservations.putIfAbsent(request.orderId(), request);
    }

    public record ReservationRequest(UUID orderId, String sku) {
    }
}
```

Orders defines a client *registration*, Spring Security’s local configuration for one OAuth client. `inventory-service` is the local registration name; `orders-inventory` is the client ID the authorization server knows. In this setup the issuer assigns `inventory-api` through its own policy. The `scope` setting requests a permission but does not set the audience.

```yaml
inventory:
  base-url: https://inventory.internal.example.com

spring:
  security:
    oauth2:
      client:
        registration:
          inventory-service:
            provider: platform
            client-id: orders-inventory
            client-secret: ${INVENTORY_CLIENT_SECRET}
            client-authentication-method: client_secret_basic
            authorization-grant-type: client_credentials
            scope:
              - inventory.reserve
        provider:
          platform:
            token-uri: https://identity.example.com/realms/platform/protocol/openid-connect/token
```

The *authorized client* is Spring Security’s pairing of a registration and a principal name with an issued access token. The principal name is a local key in this example, not a claim sent to Inventory. Use a stable name for the Orders workload so different shoppers do not get separate entries for the same machine identity.

Build the manager explicitly so the same code can run from a servlet request or a background job. `AuthorizedClientServiceOAuth2AuthorizedClientManager` uses an authorized-client service rather than depending on an inbound HTTP request. Here the token store is process-local memory. The dedicated `RestClient` gives the token one intended destination; redirects are disabled so the client does not follow a response to another URL.

```java
package com.example.orders;

import java.net.http.HttpClient;
import java.time.Duration;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.client.JdkClientHttpRequestFactory;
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
    OAuth2AuthorizedClientManager inventoryAuthorizedClientManager(
            ClientRegistrationRepository registrations) {
        var clients = new InMemoryOAuth2AuthorizedClientService(registrations);
        var manager = new AuthorizedClientServiceOAuth2AuthorizedClientManager(
                registrations, clients);
        manager.setAuthorizedClientProvider(
                OAuth2AuthorizedClientProviderBuilder.builder()
                        .clientCredentials()
                        .build());
        return manager;
    }

    @Bean
    RestClient inventoryRestClient(
            OAuth2AuthorizedClientManager inventoryAuthorizedClientManager,
            @Value("${inventory.base-url}") String baseUrl) {
        var oauth = new OAuth2ClientHttpRequestInterceptor(
                inventoryAuthorizedClientManager);
        oauth.setPrincipalResolver(new RequestAttributePrincipalResolver());

        var transport = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(2))
                .followRedirects(HttpClient.Redirect.NEVER)
                .build();
        var requests = new JdkClientHttpRequestFactory(transport);
        requests.setReadTimeout(Duration.ofSeconds(3));

        return RestClient.builder()
                .baseUrl(baseUrl)
                .requestFactory(requests)
                .requestInterceptor(oauth)
                .build();
    }
}
```

Keep the call in an adapter with a fixed relative URL. A base URL is not a destination allowlist: a caller can supply an absolute URL to a general-purpose `RestClient`. Here, the adapter takes data for a reservation, not a callback URL.

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

import static org.springframework.security.oauth2.client.web.client.RequestAttributeClientRegistrationIdResolver.clientRegistrationId;
import static org.springframework.security.oauth2.client.web.client.RequestAttributePrincipalResolver.principal;

@Component
public class InventoryClient {

    private final RestClient inventory;

    public InventoryClient(@Qualifier("inventoryRestClient") RestClient inventory) {
        this.inventory = inventory;
    }

    public void reserve(UUID orderId, String sku) {
        inventory.post()
                .uri("/internal/reservations")
                .attributes(clientRegistrationId("inventory-service"))
                .attributes(principal("orders")) // One workload, not one entry per shopper.
                .body(new ReservationRequest(orderId, sku))
                .retrieve()
                .toBodilessEntity();
    }

    public record ReservationRequest(UUID orderId, String sku) {
    }
}
```

```mermaid
flowchart LR
    adapter["InventoryClient"] -->|Sets registration and principal| interceptor["OAuth interceptor"]
    interceptor -->|Finds or obtains token| manager["Authorized client manager"]
    manager -->|Returns authorized client| interceptor
    interceptor -->|Sends bearer token| filters["Inventory filters"]
    filters -->|Allows authorized POST to proceed| mvc["Spring MVC"]
    mvc -->|Invokes handler after binding the body| controller["ReservationController"]
```

1. **InventoryClient** puts the registration name and workload principal on the outbound request for the **OAuth interceptor** to read. These are local attributes, not HTTP headers.
2. The **OAuth interceptor** asks the **Authorized client manager** to find or obtain the token for that pair.
3. The **Authorized client manager** returns the authorized client, including its access token, to the **OAuth interceptor**.
4. The **OAuth interceptor** puts the bearer token on the request delivered to **Inventory filters** over HTTPS.
5. **Inventory filters** pass the authorized `POST` to Spring MVC. MVC binds the request body and invokes **ReservationController**, which inserts the reservation only if the order ID is new. After the method completes normally, MVC sets the response status to `204 No Content`.

**Key points**
- Give the outbound client one purpose and a fixed destination.
- Reuse a workload principal as the local token-store key.
- Require both audience and operation permission at the receiving API.

## Under the Hood

At startup, Spring Boot binds the Orders registration and provider settings and supplies a `ClientRegistrationRepository`, which stores the configuration for looking up `inventory-service`. Creating the manager and interceptor does not obtain a token. On the Inventory side, Boot supplies a `JwtDecoder` from the resource-server settings, and the declared `SecurityFilterChain` prepares the authentication and authorization filters. Creating that chain does not fetch a fresh signing key for every request.

```mermaid
sequenceDiagram
    participant O as Orders interceptor
    participant M as Manager
    participant P as Client credentials provider
    participant T as Token response client
    participant I as Issuer
    participant F as Inventory filters
    participant V as Spring MVC
    participant R as ReservationController
    O->>M: Authorize inventory-service as orders
    M->>M: Load authorized client by registration and principal
    M->>P: Authorize with the stored client, if any
    alt No usable token
        P->>T: Obtain a client credentials token
        T->>I: POST to the token endpoint
        I-->>T: Return token response
        T-->>P: Return parsed token response
        P-->>M: Return new authorized client
        M->>M: Save new authorized client
    else Usable token
        P-->>M: Return null (no replacement needed)
        M->>M: Reuse stored authorized client
    end
    M-->>O: Return authorized client
    O->>F: POST with bearer token
    alt Valid token and required authority
        F->>V: Continue to MVC
        V->>R: Invoke after binding a valid body
        R-->>V: Complete normally
        V-->>F: Set 204 from ResponseStatus
        F-->>O: Return 204
    else Missing bearer token or rejected JWT
        F-->>O: Return 401
    else Valid token without required authority
        F-->>O: Return 403
    end
```

1. The **Orders interceptor** calls the **Manager**, which loads the authorized client by registration ID and principal name and invokes the client credentials provider.
2. If there is no usable token, the **provider** calls its **token response client**, which sends the client credentials request to the **Issuer**. Successful acquisition gives the manager a new authorized client to save. If the stored token is usable, the provider returns `null` and the manager reuses the stored authorized client without calling the token endpoint.
3. The **Manager** returns the authorized client to the **Orders interceptor**, which extracts the access token.
4. **Orders** sends the `POST` with a bearer token to **Inventory filters**. Inventory handles the inbound request independently of the Orders request thread.
5. If the token and scope pass, **Inventory filters** continue to **Spring MVC**. With a valid body, MVC invokes **ReservationController** and sets `204` from `@ResponseStatus` when the method completes normally.
6. A missing bearer token or rejected JWT produces `401`; an authenticated caller without the required authority receives `403`. Neither reaches the reservation handler.

**On the sending side.** Calling `retrieve().toBodilessEntity()` executes the configured `RestClient` request. Before transmission, `OAuth2ClientHttpRequestInterceptor` resolves the registration ID and principal and calls `OAuth2AuthorizedClientManager.authorize`. The implementation in this lesson uses `InMemoryOAuth2AuthorizedClientService` to load an entry by its registration-and-principal key. A stable principal avoids partitioning that store by shopper, but the store is still separate in every Orders process.

`ClientCredentialsOAuth2AuthorizedClientProvider` checks whether the existing token needs replacing, accounting for clock skew, an allowance for clocks that disagree. On a miss or near expiry, it makes a token request. With `client_secret_basic`, the client ID and secret authenticate the HTTPS request to the token endpoint using HTTP Basic; the form requests `grant_type=client_credentials` and the configured scope. The response supplies an access token and can report its lifetime in the optional `expires_in` field. After a successful exchange, the manager saves the new authorized client. When this grant needs another token, it normally repeats the grant rather than using a refresh token.

The call is synchronous from the Orders caller’s point of view. Even if the HTTP transport uses its own threads for network work, the caller waits for token acquisition when needed and then waits for Inventory. No background refresh loop was configured. The Inventory HTTP timeouts in the example are on that HTTP transport, not on the separate token endpoint client.

**On the receiving side.** The servlet security proxy `FilterChainProxy` selects the matching security chain. `BearerTokenAuthenticationFilter` resolves the bearer token from the request and passes an authentication request to an `AuthenticationManager`. For JWT authentication, `JwtAuthenticationProvider` uses the configured `JwtDecoder`. The decoder verifies the signature against a trusted issuer key and applies claim validators, including the configured issuer and audience checks and the JWT time checks.

A key set is the issuer’s published collection of public verification keys. The verifier can reuse key material, so signature validation does not mean making a token endpoint call or a key-fetch call on every `POST`. Key discovery or retrieval can still add network work when the verifier needs key material. A JWT header may carry a key ID, `kid`, that helps select a key from that trusted set; it does not authorize fetching a key from an arbitrary URL supplied by the token.

After decoding, `JwtAuthenticationConverter` creates an authenticated object with the token’s mapped authorities. The bearer filter makes that authentication available in the request’s security context. `AuthorizationFilter` applies the rule for the method and path. Only after that rule passes does Spring MVC dispatch to the controller and bind the JSON body. With stateless session management, the next request must present and authenticate its own token; it does not inherit a session from this one.

### See It Yourself

Set breakpoints at `AuthorizedClientServiceOAuth2AuthorizedClientManager.authorize`, `ClientCredentialsOAuth2AuthorizedClientProvider.authorize`, `JwtAuthenticationProvider.authenticate`, and `ReservationController.reserve`. Start with a fresh Orders instance and send two sequential successful calls, with the second before the first token reaches the provider’s renewal threshold. Both calls enter the client credentials provider; step far enough to see that only the first makes a token endpoint request. Both calls authenticate in Inventory. No raw token logging is needed.

**Key points**
- Orders caches issued access tokens; Inventory verifies presented tokens per request.
- A cold or expiring client token adds an issuer round trip to the calling thread.
- Authentication and authorization finish before the reservation controller runs.

## Design for Expiry and Failure

A warm instance and a newly started instance do not have the same dependencies on a request. The warm instance may have a usable token, and Inventory may have the verification key. A cold rollout can require many instances to contact the issuer at once. Token expiry can produce a similar burst if replicas acquired tokens together. An in-memory store provides reuse, not a guarantee that concurrent misses will collapse into one token request.

```mermaid
flowchart TD
    call["Orders call"] --> usable{"Usable cached token?"}
    usable -->|Yes, skip token endpoint| send["Send to Inventory"]
    usable -->|No| acquire["Ask issuer for token"]
    acquire --> available{"Token acquired?"}
    available -->|Yes| send
    available -->|No| fail["Fail before Inventory"]
    send --> verify["Inventory validates JWT; may need to fetch verification keys"]
```

1. **Orders call** reaches the client credentials provider, which evaluates **Usable cached token?** for the registration and workload principal.
2. If the answer is yes, **Send to Inventory** uses the cached token without calling the token endpoint. Inventory may still need to fetch verification keys.
3. If the answer is no, **Ask issuer for token** adds a network request before Inventory can be contacted.
4. **Token acquired?** checks whether Orders successfully obtained a token. If the exchange fails—for example, the issuer rejects the credential or the response times out—**Fail before Inventory** means no reservation request was transmitted.

Use separate time budgets for token acquisition and the Inventory call, and account for both in the checkout deadline. The transport settings in the code illustrate where to cap the business request; configure the token endpoint transport separately in production. During a rollout, pace new replicas so they do not all start cold at once. If measurement shows repeated token requests from one process for the same key, coordinate those renewals in that process. A shared token store adds another network dependency and widens access to bearer credentials; do not introduce one merely to avoid a few normal token requests per replica.

Look at which side failed before deciding whether to retry. A token endpoint rejecting the client credential points to a bad secret or issuer configuration. An Inventory `401` points to failed authentication: expired token, wrong audience, or signature validation failure are examples. An Inventory `403` for an otherwise valid token points to missing permission. Neither response justifies an unconditional retry. If you deliberately implement token eviction and a one-time retry for a diagnosed stale-token case, keep that policy separate from retries for checkout failures. The example does not install an interceptor failure handler to evict tokens on downstream rejection.

A timeout on the reservation request is different from a failed token request: Inventory may have committed the reservation before Orders stopped waiting. A production reservation endpoint needs an idempotency key, a stable identifier for repeated attempts at the same operation, backed by a durable uniqueness rule. The sample uses the order ID as an in-process key, but it provides no cross-replica guarantee or payload conflict detection. Pair a real reservation key with a check that repeated submissions describe the same operation.

Rotate the client credential and the issuer signing key as separate changes. For the client credential, deploy the new secret and verify fresh token acquisition before retiring the old secret if the issuer supports an overlap. A cached access token can make a broken credential rollout look healthy until the next exchange. For signing keys, publish new verification material before using it to sign, and retain old verification keys long enough for still-valid tokens to age out. Keep clocks synchronized and keep bearer tokens and secrets out of traces, headers captured by tooling, and exception logs.

**Key points**
- Budget and measure token endpoint calls separately from Inventory calls.
- Distinguish an issuer failure from a downstream `401`, `403`, or timeout.
- Test credential rotation by forcing fresh acquisition, not by observing cached-token success.

## What Service-to-Service Authentication Is NOT

```mermaid
flowchart LR
    callStep["Inventory request"] --> user["User delegation"]
    callStep --> network["Network location"]
    callStep --> transport["Transport identity"]
    callStep --> workload["Workload token and permission"]
```

1. **Inventory request** raises separate questions about the caller, its permissions, and the connection that carried it.
2. **User delegation** is relevant if Inventory must act with the shopper’s authority. It is not what a client credentials token conveys.
3. **Network location** can limit who reaches Inventory. It does not identify the logical caller or grant a reservation.
4. **Transport identity** can identify the peer on a connection. It does not automatically define which HTTP operations that peer may use.
5. **Workload token and permission** are what this API checks: a token issued for Inventory with permission to reserve stock.

### Not Blind User Token Forwarding

Delegation means a service acts with authority derived from a user. If Inventory truly needs to authorize the shopper, design an explicit delegation flow with the issuer and a token intended for Inventory. Do not make the checkout endpoint’s inbound credential the default for every outbound call.

Here is the wrong way and the right way side by side. The wrong method is an illustration, not a production fallback.

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.web.client.RestClient;

public final class ReservationCallComparison {

    private final RestClient plainInventory;
    private final InventoryClient workloadInventory;

    public ReservationCallComparison(
            RestClient plainInventory, InventoryClient workloadInventory) {
        this.plainInventory = plainInventory;
        this.workloadInventory = workloadInventory;
    }

    public void reserveByForwardingUserToken(
            UUID orderId, String sku, String shopperAccessToken) {
        plainInventory.post()
                .uri("/internal/reservations")
                .headers(headers -> headers.setBearerAuth(shopperAccessToken)) // Wrong audience or actor.
                .body(new InventoryClient.ReservationRequest(orderId, sku))
                .retrieve()
                .toBodilessEntity();
    }

    public void reserveAsOrders(UUID orderId, String sku) {
        workloadInventory.reserve(orderId, sku); // Use Orders' Inventory permission.
    }
}
```

A shopper token for the Orders API fails the Inventory audience check even if both APIs trust the same issuer. If you need to record who initiated the order, keep that as audit data and keep the authenticated service caller as a separate field. An asserted shopper ID is not a credential.

### Not Trusting the Internal Network

A private address, a service discovery name, and a network rule tell you about reachability. They do not tell Inventory who is making an HTTP request. A compromised workload on an allowed network can still attempt a call. Keep the network restriction to reduce who can connect, and keep the application rule to decide what an authenticated caller can do. A header such as `X-Caller` supplied by the caller cannot replace either check.

### Not a Replacement for Transport Security

With mutual TLS, or mTLS, both peers authenticate with certificates during the TLS handshake. You can authorize a verified certificate identity directly in a deployment that has clear workload identities and a way to manage certificates. You do not have to add OAuth just to satisfy a pattern. Use a workload token when issuer-managed audiences and operation permissions solve a distinct problem.

Ordinary mTLS on the connection does not, by itself, bind an OAuth bearer token to the certificate. If you need a stolen token to be unusable on another connection, choose a sender-constrained token design, where the receiver verifies that the presenter holds the key bound to the token. That is a different token contract from the bearer example.

**Key points**
- Do not confuse user delegation with workload access.
- Use network controls and application authorization for different decisions.
- Use mTLS for peer identity; define operation permissions explicitly.

## Putting It All Together

Verify the boundary with an actual Inventory HTTP request and tokens minted under your test issuer’s policy. Use one token for another audience and one valid Inventory token without `inventory.reserve`. Keep the rest of each token valid so a rejection identifies the check you meant to test. A test that injects an authenticated principal can exercise the scope rule, but it cannot prove that the decoder rejects an invalid signature or wrong audience.

```mermaid
flowchart TD
    request["Reservation POST"] --> valid{"Valid Inventory token?"}
    valid -->|No| unauthorized["401 Unauthorized"]
    valid -->|Yes| scope{"Reservation scope?"}
    scope -->|No| forbidden["403 Forbidden"]
    scope -->|Yes| mvc["Dispatch to Spring MVC"]
    mvc -->|Valid body and normal handler completion| success["204 No Content"]
```

1. **Reservation POST** enters the security chain before application code can record anything.
2. **Valid Inventory token?** checks for a credential with an acceptable signature, issuer, audience, and time claims. A missing or invalid credential leads to **401 Unauthorized**.
3. A valid credential reaches **Reservation scope?** Inventory checks for `SCOPE_inventory.reserve`. A missing authority leads to **403 Forbidden** without a write.
4. When both checks pass and the controller handles a valid test body, the caller gets **204 No Content**.

Run these probes against a test deployment with a disposable order ID. Supply the three short-lived test tokens and `INVENTORY_URL` in the environment. The probe prints the status, not the token or response headers. Passing the authorization header through `curl`’s standard input keeps the expanded token out of its command-line arguments; do not enable shell tracing.

```bash
#!/usr/bin/env bash
set -euo pipefail

: "${INVENTORY_URL:?Set the test Inventory HTTPS URL}"
: "${OTHER_AUDIENCE_TOKEN:?Provide a valid token for a different API}"
: "${MISSING_SCOPE_TOKEN:?Provide an Inventory token without reservation scope}"
: "${INVENTORY_TOKEN:?Provide an Inventory token with reservation scope}"

probe() {
  local token="$1"
  local expected="$2"
  local actual
  actual=$(
    printf 'Authorization: Bearer %s\n' "$token" |
      curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
        --max-time 5 --header @- --header 'Content-Type: application/json' \
        --data '{"orderId":"c0524047-8db0-41e6-bdae-f4dfa611fb77","sku":"CHAIR-42"}' \
        "${INVENTORY_URL}/internal/reservations"
  )
  printf 'Expected %s, received %s\n' "$expected" "$actual"
  [[ "$actual" == "$expected" ]]
}

probe "$OTHER_AUDIENCE_TOKEN" 401
probe "$MISSING_SCOPE_TOKEN" 403
probe "$INVENTORY_TOKEN" 204
```

Then make the same reservation through Orders. Test once with no cached token and once with a usable token. The direct probes cover what Inventory trusts; the Orders calls cover the registration, client credential, token endpoint, and outbound header. Test them separately so an issuer configuration error does not look like a broken authorization rule.

The finished design has a clear owner for each decision. Orders handles the shopper’s request and identifies itself to the issuer. The issuer decides whether Orders may obtain the Inventory permission. Inventory verifies that permission before touching stock. If the issuer stops responding, you can tell which calls still have a usable token and which fail before Inventory ever sees a request.

**Key points**
- Prove that the API rejects the wrong audience as well as the wrong permission.
- Exercise cold and warm token acquisition through the actual Orders client.
- Keep caller identity, operation permission, and reservation state as separate concerns.
