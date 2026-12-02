# OAuth2 Flows

Maya’s order API starts with one caller: a Spring web application. A warehouse operator signs in, clicks **Reserve stock**, and expects the application to act on her behalf. The API needs to know both what the caller may do and whose order it is allowed to change.

Then Maya adds a nightly reconciliation job. It reads the same API, but nobody is sitting at a browser at 2 a.m. Reusing an operator’s credential would make the job fail when that person loses access. It would also make the audit trail say a person performed work that a service did.

Maya gives the two callers different ways to get an *access token*, a credential an API accepts for a limited set of operations. The web application gets one after a browser interaction. The job gets one by proving its own identity. A separate service, the *authorization server*, issues both tokens; the order API, called the *resource server*, validates them.

Now Maya can disable the job without signing out warehouse operators. She can also give the job permission to read orders without letting it reserve stock. Those outcomes come from choosing the right flow **and** enforcing different permissions at the API.

**An OAuth2 flow is the sequence by which a client obtains an access token from an authorization server, either under authority delegated by a user or under authority assigned to the client itself.**

## Start With Whose Authority You Need

The *client* is the application asking for the token, not necessarily the person using it. In Maya’s first case, the Spring web application is the client and the warehouse operator is the user. In the second, the reconciliation job is the client and there is no user. Decide which of those identities the API needs before choosing a flow.

```mermaid
flowchart TD
    Q["Whose authority does the API need?"]
    U["Warehouse operator"]
    J["Reconciliation job"]
    C["Authorization code flow"]
    M["Client credentials flow"]
    Q -->|User delegates access| U
    Q -->|Service acts for itself| J
    U --> C
    J --> M
```
1. **Whose authority does the API need?** Start with the operation and the identity that must appear in its access decision and audit record.
2. **Warehouse operator** is the user whose authority the web application needs to reserve stock. The application sends the operator through the **Authorization code flow**.
3. **Reconciliation job** has authority assigned directly to the service. It uses the **Client credentials flow** without inventing a user or starting a browser session.

In the authorization code flow, the browser visits the authorization server’s *authorization endpoint*. The server authenticates the user if needed and decides whether to grant access. It redirects the browser back to the client with an *authorization code*: a brief, single-use value the client exchanges for an access token at the *token endpoint*. The browser carries the code, not the access token. For a server-side web client, the exchange happens directly between the two servers.

In the client credentials flow, the client goes straight to the token endpoint. For this lesson, the job authenticates with a client ID and secret. The authorization server checks the registration and issues a token under the job’s authority. There is no user grant, authorization code, or callback.

A *scope* is a named permission requested by a client and granted by the authorization server. Here, `orders.reserve` permits a stock reservation and `orders.read` permits reading orders. A scope does not identify a specific order or tenant. The order API still has to check which records the caller is allowed to touch. An *audience* identifies the intended recipient of a token. The API should check that it is an intended recipient, not accept a token simply because it contains a familiar scope.

A *confidential client* can protect its credentials, as a backend application can. A *public client* cannot reliably keep a shared secret, as with a browser-only application or an installed mobile app. Both can use authorization code with Proof Key for Code Exchange (PKCE). Client credentials is for confidential clients; pasting a secret into shipped JavaScript does not make a client confidential.

**Key points**
- Choose a flow by whose authority the operation needs.
- Authorization code uses a browser redirect and a separate token exchange.
- Client credentials gives a service its own authority, not a user identity.

## Wire the Two Clients

Add `org.springframework.boot:spring-boot-starter-security-oauth2-client` to the Spring Boot application. For the servlet application shown here, also use `org.springframework.boot:spring-boot-starter-webmvc`, and add `org.springframework.boot:spring-boot-starter-restclient` so Boot auto-configures the `RestClient.Builder` that the job's client injects. The example puts both callers in one application to show the distinction in configuration. In production, deploy them separately if they have different owners, credentials, or failure budgets.

A *client registration* is the local description of a client: its ID, how it authenticates, its allowed flow, and where it sends OAuth2 requests. Define two registrations in `application.yml`. Register the corresponding clients at the authorization server as well; local configuration does not grant a scope or authorize a callback there.

```yaml
spring:
  security:
    oauth2:
      client:
        registration:
          warehouse:
            provider: company
            client-id: warehouse-web
            client-secret: ${WAREHOUSE_CLIENT_SECRET}
            client-authentication-method: client_secret_basic
            authorization-grant-type: authorization_code
            redirect-uri: "https://warehouse.example.com/login/oauth2/code/{registrationId}"
            scope:
              - orders.reserve
          reconciliation:
            provider: company
            client-id: orders-reconciliation
            client-secret: ${RECONCILIATION_CLIENT_SECRET}
            client-authentication-method: client_secret_basic
            authorization-grant-type: client_credentials
            scope:
              - orders.read
        provider:
          company:
            authorization-uri: https://identity.example.com/oauth2/authorize
            token-uri: https://identity.example.com/oauth2/token
            user-info-uri: https://identity.example.com/userinfo
            user-name-attribute: sub
```

`client_secret_basic` sends the client credentials using HTTP Basic authentication at the token endpoint. It does not send the operator’s password. Use HTTPS for all remote endpoints. These URLs are examples, not paths Spring requires the authorization server to expose.

The web example uses Spring Security’s OAuth2 login support to establish a local session. Without the `openid` scope, this configuration assumes the provider exposes a user-info endpoint, that the granted token can call it, and that the returned user data contains a stable `sub` attribute. Those are provider requirements, not guarantees of OAuth2. In this lesson, the important part is how the web client obtains its token; the login lesson covers OpenID Connect and how clients establish user identity.

```java
package com.example.orders;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.oauth2.client.web.DefaultOAuth2AuthorizationRequestResolver;
import org.springframework.security.oauth2.client.web.OAuth2AuthorizationRequestCustomizers;
import org.springframework.security.oauth2.client.registration.ClientRegistrationRepository;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class WarehouseSecurity {

    @Bean
    SecurityFilterChain warehouseChain(
            HttpSecurity http, ClientRegistrationRepository registrations) throws Exception {
        var requests = new DefaultOAuth2AuthorizationRequestResolver(
                registrations, "/oauth2/authorization");
        requests.setAuthorizationRequestCustomizer(
                OAuth2AuthorizationRequestCustomizers.withPkce());

        return http
                .authorizeHttpRequests(requestsToSecure -> requestsToSecure
                        .anyRequest().authenticated())
                .oauth2Login(login -> login.authorizationEndpoint(
                        endpoint -> endpoint.authorizationRequestResolver(requests)))
                .build();
    }
}
```

Start the browser flow at `/oauth2/authorization/warehouse`. The authorization server must allow the exact expanded callback `https://warehouse.example.com/login/oauth2/code/warehouse`. PKCE gives each attempt a random secret called a *code verifier*. The client sends a hash of it, the *code challenge*, on the first redirect and sends the verifier only when exchanging the code. An authorization server that enforces PKCE rejects the exchange if the verifier does not match. Configure the server to require PKCE for this registration rather than merely hoping every request includes it.

The job takes a different path. An *authorized client* pairs a registration with a local principal name and holds the resulting token. A *principal* is an identity under which application work runs. Here, the job uses a stable local name to store and find its token; that name is not sent to the authorization server as a user identity.

```java
package com.example.orders;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.oauth2.client.AuthorizedClientServiceOAuth2AuthorizedClientManager;
import org.springframework.security.oauth2.client.OAuth2AuthorizedClientManager;
import org.springframework.security.oauth2.client.OAuth2AuthorizedClientProviderBuilder;
import org.springframework.security.oauth2.client.OAuth2AuthorizedClientService;
import org.springframework.security.oauth2.client.registration.ClientRegistrationRepository;

@Configuration(proxyBeanMethods = false)
public class ReconciliationOAuth2 {

    @Bean
    OAuth2AuthorizedClientManager reconciliationClientManager(
            ClientRegistrationRepository registrations,
            OAuth2AuthorizedClientService authorizedClients) {
        var manager = new AuthorizedClientServiceOAuth2AuthorizedClientManager(
                registrations, authorizedClients); // Does not require a servlet request.
        manager.setAuthorizedClientProvider(
                OAuth2AuthorizedClientProviderBuilder.builder()
                        .clientCredentials()
                        .build());
        return manager;
    }
}
```

The job calls `readOrders()` from its scheduler or batch step. The initial `RestClient` request targets the order API and carries the access token in the `Authorization` header. Because anyone holding a bearer token can present it, disable redirects or ensure that the underlying HTTP client never forwards the header to another origin. A fixed base URL alone does not enforce that restriction.

```java
package com.example.orders;

import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.security.oauth2.client.OAuth2AuthorizeRequest;
import org.springframework.security.oauth2.client.OAuth2AuthorizedClientManager;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
public class ReconciliationOrders {

    private final OAuth2AuthorizedClientManager clients;
    private final RestClient orders;

    public ReconciliationOrders(
            @Qualifier("reconciliationClientManager") OAuth2AuthorizedClientManager clients,
            RestClient.Builder restClients) {
        this.clients = clients;
        this.orders = restClients.baseUrl("https://orders.example.com").build();
    }

    public String readOrders() {
        var request = OAuth2AuthorizeRequest.withClientRegistrationId("reconciliation")
                .principal("orders-reconciliation-job") // Stable local storage key.
                .build();
        var client = clients.authorize(request);
        if (client == null) {
            throw new IllegalStateException("Reconciliation client could not be authorized");
        }

        return orders.get()
                .uri("/orders")
                .headers(headers -> headers.setBearerAuth(client.getAccessToken().getTokenValue()))
                .retrieve()
                .body(String.class);
    }
}
```

```mermaid
flowchart LR
    B["Browser"] -->|Start warehouse request| W["Warehouse chain"]
    W -->|Use warehouse| R["Client registrations"]
    J["Reconciliation job"] -->|Authorize reconciliation| M["Job client manager"]
    M -->|Use reconciliation| R
    M -->|Return authorized client| J
    J -->|GET with bearer token| A["Order API"]
```
1. **Browser** starts the warehouse request at `/oauth2/authorization/warehouse`. **Warehouse chain** handles the redirect flow rather than asking the operator for credentials itself.
2. **Warehouse chain** looks up `warehouse` in **Client registrations** to find the provider endpoints, scopes, and callback.
3. **Reconciliation job** asks **Job client manager** to authorize the `reconciliation` registration without a browser or a servlet request.
4. **Job client manager** looks up `reconciliation` in **Client registrations** when it needs the registration for authorization. It uses the job’s client credentials, not the web client’s.
5. **Job client manager** returns an authorized client with a usable token, either reused or newly obtained.
6. **Reconciliation job** sends that token with its `GET` request to **Order API**. The API makes its own access decision.

**Key points**
- Give the web application and the job separate client registrations and permissions.
- Use PKCE for the code exchange even when the web client also authenticates with a secret.
- Use a service-backed authorized-client manager for work outside a servlet request.

## Under the Hood

At startup, Boot binds the OAuth2 client properties and, in the absence of a replacement, supplies an `InMemoryClientRegistrationRepository`. It holds `ClientRegistration` objects keyed by registration ID. Building the `SecurityFilterChain` configures the filters for browser authorization and login. At runtime, `FilterChainProxy` invokes them when that chain matches the request. The service-backed manager is a separate object; the scheduler calls it directly. None of these objects contains a newly issued token just because the application has started.

### The Browser Round Trip

```mermaid
sequenceDiagram
    participant B as Browser
    participant R as Redirect filter
    participant S as Session store
    participant A as Auth server
    participant L as Login filter
    B->>R: GET warehouse start
    R->>S: Save authorization request
    R-->>B: Redirect with state and challenge
    B->>A: Request authorization
    A-->>B: Redirect with code and state
    B->>L: GET warehouse callback
    L->>S: Remove matching request
    S-->>L: Return original request
    L->>A: POST code and verifier
    A-->>L: Return tokens
    L->>A: GET user info
    A-->>L: Return user attributes
    L-->>B: Redirect after login
```
1. **Browser** requests `/oauth2/authorization/warehouse`. **Redirect filter** handles this request on a servlet thread and resolves `warehouse` to its client registration.
2. **Redirect filter** saves an authorization request in **Session store**. It includes the random `state` value and the PKCE verifier, which the client will need on the callback.
3. **Redirect filter** responds to **Browser** with a redirect containing the `state` and challenge, not the verifier. The servlet thread finishes; it does not wait for the operator.
4. **Browser** follows the redirect to **Auth server**. That server handles user authentication and decides whether to authorize the requested scope.
5. **Auth server** redirects **Browser** to the registered callback with the code and the same `state`.
6. **Browser** requests the callback. **Login filter** handles it on a servlet thread that need not be the original thread.
7. **Login filter** asks **Session store** to remove the saved request that matches the returned `state`. Without a matching request, the callback fails rather than starting an exchange.
8. **Session store** returns the original request, including the verifier and information needed to finish this attempt.
9. **Login filter**, through its authentication components, posts the code and verifier to **Auth server**. This confidential client also authenticates itself.
10. **Auth server** checks the client and code, checks the redirect URI and verifier, and returns an access token. A response can also contain a refresh token, a credential for obtaining a later access token.
11. **Login filter**, through its user service, calls **Auth server** for user information using the access token in this provider configuration.
12. **Auth server** returns user attributes, including the configured `sub` used as the name.
13. **Login filter** completes the local login and redirects **Browser**. Spring stores the authenticated identity for later requests; the redirect does not carry the access token.

The **Redirect filter** is `OAuth2AuthorizationRequestRedirectFilter`. It calls `DefaultOAuth2AuthorizationRequestResolver.resolve(...)`, which builds an `OAuth2AuthorizationRequest` from the registration and runs the configured PKCE customizer. The default request repository, `HttpSessionOAuth2AuthorizationRequestRepository`, keeps the request as a session attribute. *State* connects the response to the attempt this browser started; PKCE connects the code exchange to the client that started it. Neither replaces the other’s job in this configuration.

The **Login filter** is `OAuth2LoginAuthenticationFilter`. Its `attemptAuthentication(...)` reads the response and retrieves and removes the matching request. It submits an `OAuth2LoginAuthenticationToken` to the `AuthenticationManager`. For this example without `openid`, `OAuth2LoginAuthenticationProvider` handles it. It delegates the code exchange to `OAuth2AuthorizationCodeAuthenticationProvider`, which uses an access-token response client. `RestClientAuthorizationCodeTokenResponseClient` sends the blocking token request. The provider then uses `DefaultOAuth2UserService` to load the user attributes.

After successful authentication, `OAuth2LoginAuthenticationFilter` converts the result to an `OAuth2AuthenticationToken` and saves the `OAuth2AuthorizedClient` through an `OAuth2AuthorizedClientRepository`. The authentication filter’s success processing saves the security context and invokes the success handler. The security context holds the authenticated identity for the application; the authorized client holds credentials for calling a remote service. Treat them as separate records when you design session storage and token storage.

### The Job Path

On the scheduler or batch worker thread, `AuthorizedClientServiceOAuth2AuthorizedClientManager.authorize(...)` looks for an authorized client via `OAuth2AuthorizedClientService`, using the registration ID and principal name. In this setup, Spring Boot's OAuth2 client auto-configuration supplies an `InMemoryOAuth2AuthorizedClientService` bean when no replacement service is configured. It stores those records in a process-local concurrent map. A restart loses the entries. A second replica has its own map.

The manager invokes the configured `ClientCredentialsOAuth2AuthorizedClientProvider`. If an existing access token is still usable, allowing for clock skew, the provider does not obtain a new one and the manager can return the existing authorized client. If the token is missing or near expiry, the provider uses `RestClientClientCredentialsTokenResponseClient` to send a blocking `client_credentials` request. On success, the manager saves the new authorized client and returns it. The job gets a fresh access token with its client credentials rather than depending on a refresh token.

The same worker then calls the order API. The client manager does not validate the token on the API’s behalf. The API checks the token’s validity and intended audience and decides whether the resulting authority permits the operation. A successful token exchange only proves that the authorization server issued a token.

### See It Yourself

Set breakpoints in `DefaultOAuth2AuthorizationRequestResolver.resolve(...)`, `HttpSessionOAuth2AuthorizationRequestRepository.removeAuthorizationRequest(...)`, and `OAuth2LoginAuthenticationFilter.attemptAuthentication(...)`. Visit `/oauth2/authorization/warehouse` and watch the initial request finish before the callback arrives. In the browser’s network panel, check the redirect parameter **names** for `state` and `code_challenge`. The token exchange is a server-to-server request; you will not see it in that panel.

For the job, break in `ClientCredentialsOAuth2AuthorizedClientProvider.authorize(...)` and `RestClientClientCredentialsTokenResponseClient.getTokenResponse(...)`. Invoke the same job twice with a token whose lifetime extends beyond the provider’s expiry buffer. The provider runs twice, but the token response client should run only on the first invocation. Use a development provider and do not copy token values, codes, verifiers, or secrets into logs or screenshots.

**Key points**
- Startup builds registrations, filters, and managers; requests and jobs acquire tokens at runtime.
- The browser round trip spans two servlet requests joined by saved authorization state.
- The token endpoint call blocks the callback thread or the job worker that needs it.
- The authorized-client store allows reuse; it does not guarantee one exchange across all workers.

## Design for Expiry, Load, and Failure

Test the callback through the real load balancer. If the first request lands on one replica and the callback lands on another that cannot read its session, the callback has no saved request. The operator sees a login failure even though the authorization server issued a valid code. Use shared session storage or routing that keeps both requests on the same replica. Routing alone does not protect an in-flight attempt if that replica restarts. Test cookie behavior in the browser too: a valid callback URL is not enough if the browser fails to send the session cookie.

```mermaid
flowchart TD
    J["Job worker"] --> T["Usable stored token?"]
    T -->|Yes| O["Call Order API"]
    T -->|No| A["Call token endpoint"]
    A -->|Token issued| S["Save authorized client"]
    S --> O
    A -->|Rejected or unavailable| F["Fail job step"]
```
1. **Job worker** starts a unit of reconciliation work and asks **Usable stored token?** before making the order request. A token near expiry may already count as unusable.
2. On **Yes**, the worker moves directly to **Call Order API** and avoids a trip to the authorization server.
3. On **No**, the worker must **Call token endpoint** with the reconciliation client credentials rather than send an expired token.
4. On **Token issued**, **Save authorized client** records the new token so later runs can reuse it. The worker can then **Call Order API**.
5. On **Rejected or unavailable**, **Fail job step** without calling the order API. Report the failure as part of the job run instead of silently treating it as an empty order list.

Reuse makes normal traffic cheap, but expiry can concentrate traffic. If dozens of workers find the same token expired at once, a concurrent map keeps its entries consistent; it does not make “read, request, save” a single operation. Multiple workers can each request a token. Start with bounded job concurrency and stable storage keys. If measurements show duplicate exchanges hurting the provider, coordinate acquisition for the same registration and principal so one worker obtains the token and the others reuse it. Measure before adding coordination across replicas.

A slow authorization server ties up job workers and servlet callback threads. Set connection and response time limits on token endpoint clients as well as on the order API client, and fit both into the total time allowed for the operation. Record token request latency and outcomes by registration, without logging credentials or tokens. Separate an OAuth2 `invalid_client` response, which calls for a configuration or credential check, from a network timeout or a temporary provider failure. Do not retry either in a tight loop.

Be especially careful retrying a code exchange. A timeout can mean the server consumed the one-time code and the response was lost. Repeating the request can then fail even though the first exchange succeeded at the provider. Start a new browser authorization attempt when the outcome is uncertain. Job token requests do not consume a browser code, but their retries still need a small budget and delays so an outage does not multiply load.

One easy mistake is to treat a user session as a prerequisite for every token request. The following helper deliberately makes that assumption. It can work during a browser request, which makes it a poor test of the scheduled path.

```java
package com.example.orders;

import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.client.OAuth2AuthorizeRequest;

public final class SessionBoundReconciliationRequest {

    public OAuth2AuthorizeRequest create() {
        var user = SecurityContextHolder.getContext().getAuthentication();
        return OAuth2AuthorizeRequest.withClientRegistrationId("reconciliation")
                .principal(user) // Wrong: a scheduler may have no authenticated user.
                .build();
    }
}
```

Build the request from the job’s identity instead, as `ReconciliationOrders` does. This makes the persistence key independent of who last used the website. The job’s authority already comes from the reconciliation client registration and the authorization server’s grant, not from the local principal name. Do not use a new random principal name for each run: it prevents token reuse even if the old token is still valid. Do not use one shared name to combine tokens that represent different users.

A second mistake is to treat every API denial as an expired token. A `401 Unauthorized` with a bearer `invalid_token` challenge can justify discarding the rejected token and trying once with a new one, if repeating the API operation is safe. A `403 Forbidden` for insufficient scope calls for checking the permission configuration, not repeatedly minting the same token. A stock reservation that may already have succeeded should not be replayed without an application-level safeguard against duplicate reservations.

**Key points**
- Make the saved browser authorization request available to the replica that receives the callback.
- Bound parallel work and observe acquisition bursts around token expiry.
- Diagnose acquisition failures separately from API denials; retries cannot grant missing authority.
- Give each job a stable local principal instead of borrowing a browser user.

## What OAuth2 Flows Is NOT

```mermaid
flowchart TD
    T["Access token issued"] --> I["Identity is a separate question"]
    T --> P["Order permission is a separate check"]
    T --> H["Another API must be an intended recipient"]
```
1. **Access token issued** means the authorization server returned a credential. It does not establish every fact the client or receiving API needs.
2. **Identity is a separate question** means the web application must establish who is signing in through a suitable identity protocol or provider contract.
3. **Order permission is a separate check** means the receiving API still checks the operation and the specific order.
4. **Another API must be an intended recipient** means the caller cannot assume the token is valid at a second destination. A token can have more than one intended recipient.

### Not a Login Protocol by Itself

OAuth2 describes delegated access, not a standard way for a client to verify a user’s identity. OpenID Connect adds an *ID token*, an assertion about user authentication addressed to the client. Do not use an ID token as the order API’s bearer credential, or treat an arbitrary access token as proof of who signed into the web application. The provider-specific user-info contract in the example is separate from the code grant.

### Not a Substitute for Order Authorization

`orders.reserve` tells the API that a reservation is within the token’s granted scope. It does not say the caller may reserve stock for warehouse `W-17`. The API must check that warehouse against its own rules. For example, the reconciliation token must fail a reservation request even if it came from a trusted scheduler and passed validation. Avoid using the caller’s network location or the mere presence of a valid token as the permission check.

### Not a Universal Credential for Downstream Calls

Suppose the order API needs to call an inventory API. Forwarding the incoming token is correct only if it is intended for inventory and the design explicitly permits that delegation. If inventory needs only the order service’s identity, use a separate service credential for that call. If inventory needs the operator’s authority, obtain an appropriately scoped token through a delegation mechanism your authorization server supports. A new client credentials token cannot preserve the operator’s identity.

**Key points**
- Keep user identity, granted scope, and record-level permission separate.
- Validate audience before accepting a token at any API.
- A service acting for itself does not inherit the authority of an upstream user.

## Putting It All Together

Draw one line from every business operation to its caller, client registration, token, and required permission. For Maya, the result is two paths to the same API with different authorization outcomes. Use the diagram as a release check: for each path that should succeed, test a nearby path that should fail.

```mermaid
flowchart LR
    U["Operator at warehouse app"] --> W["Warehouse client"]
    W -->|Authorization code with PKCE| A["Auth server"]
    J["Reconciliation job"] --> R["Reconciliation client"]
    R -->|Client credentials| A
    A -->|orders.reserve| C["Warehouse access token"]
    A -->|orders.read| D["Job access token"]
    C -->|Present for a reservation| O["Order API: validate token and enforce access rules"]
    D -->|Present for a read| O
```
1. **Operator at warehouse app** starts a task that needs the operator’s delegated authority. **Warehouse client** handles acquiring that authority.
2. **Warehouse client** uses authorization code with PKCE at **Auth server**, which binds the exchange to the attempt that started it.
3. **Reconciliation job** runs without an operator. **Reconciliation client** represents the job’s separate service identity.
4. **Reconciliation client** authenticates to **Auth server** using client credentials. The server does not ask for a user session.
5. **Auth server** grants `orders.reserve` in **Warehouse access token**, intended for the order API.
6. **Auth server** grants `orders.read` in **Job access token**, also intended for the order API but without reservation authority.
7. **Warehouse access token** reaches **Order API** for a reservation. The API validates the token and checks both the scope and the operator’s access to the warehouse.
8. **Job access token** reaches **Order API** for reads. The API validates it and applies the job’s read rules; a reservation with the same token is denied.

Verify the whole boundary, not just a successful login. Try a callback with missing authorization state and confirm no code exchange occurs. Run the job twice with a usable stored token, then run it again after expiry. Submit the job token to a reservation endpoint and a valid token for another audience to the read endpoint. Both requests must fail, but for different reasons. Those tests show whether your choice of flow survived contact with the application that actually enforces it.

**Key points**
- Give user delegation and service authority separate registrations, credentials, and scopes.
- Test the callback, token reuse, and expiry as well as the successful API calls.
- Prove that an otherwise valid token fails when its scope or audience is wrong.
