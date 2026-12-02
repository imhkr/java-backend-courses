# JWT and OAuth2 Resource Server

The invoice API at Northwind works in development, where the same team runs the browser and the backend. Then the billing team adds a nightly reconciliation job. Now two clients need `GET /invoices/{id}`, and the API needs to tell the difference between a caller that can read invoices and one that cannot.

Northwind already has an authorization server: a service that issues access tokens after deciding what a client may do, with or without a user present. An access token is a credential meant for an API. OAuth 2.0 defines how clients obtain and use that credential without giving the invoice API responsibility for passwords or client login.

The team first tries reading the token as text and checking for `invoices.read`. That tells them what the token says, not whether they should believe it. A JSON Web Token, or JWT, carries named values called *claims*. In this lesson, the JWT is signed: the API uses a trusted public key to verify that the signed content came from a holder of the corresponding private key and was not changed.

The team pins the API to Northwind’s issuer, checks that each token is meant for the invoice API, and requires the `invoices.read` scope. A scope is an identifier for a permission granted to the client. The API now rejects an untrustworthy token before considering its permissions, and rejects a trustworthy token without the required scope before the controller runs.

**An OAuth 2.0 resource server is an API that accepts access tokens, validates them against its trust policy, and uses the resulting authenticated identity and permissions to decide what requests may proceed.**

## The Trust Contract

The browser and the reconciliation job both send `Authorization: Bearer <access-token>`. *Bearer* means possession is enough to present the credential; the caller does not have to prove ownership of a separate key. That makes HTTPS essential and makes a copied token dangerous for as long as the API will accept it.

The invoice API trusts an *issuer*, the authorization server identified by the token’s `iss` claim. It also requires an *audience*, the intended recipient identified by `aud`. Northwind issues tokens for several APIs, so a token that passes signature and issuer checks can still be unsuitable for invoices. The API requires `invoice-api` as an audience, not just any audience from Northwind.

A signed compact JWT has three dot-separated parts: a header, a payload, and a signature. The header identifies the signing algorithm and may identify the signing key with a key ID, `kid`. The payload contains claims such as `iss`, `aud`, and `exp`, the expiration time. Anyone holding the token can read its header and payload. Decoding those two parts is not verification, and signing does not encrypt them.

```mermaid
flowchart LR
    C["Client"] -->|"Obtains a token from"| I["Issuer"]
    C -->|"Presents the token to"| A["Invoice API"]
    I -->|"Publishes public keys for"| A
    A -->|"Trust checks pass"| S["Scope check"]
    S -->|"Scope is present"| R["Invoice response"]
```
1. **Client** obtains an access token from **Issuer**. The browser and reconciliation job can obtain tokens differently without changing how the API receives them.
2. **Client** presents the token to **Invoice API**. The API treats the token as input supplied by the caller, not as an authenticated identity.
3. **Issuer** publishes public keys for **Invoice API** to use. The API gets them from a trusted address; the token does not get to tell the API which server to trust.
4. **Invoice API** checks the signature, issuer, audience, and applicable time claims before proceeding to **Scope check**. A signed token meant for another API does not reach this step.
5. **Scope check** requires `invoices.read` before the API can return an **Invoice response**. A route-wide permission does not by itself give the caller access to every invoice.

Do not confuse a `401 Unauthorized` response with a `403 Forbidden` response. On this protected route, a missing bearer token or a token rejected as invalid yields a `401` challenge. A service failure, such as an error retrieving signing keys, can prevent authentication without producing that challenge. An accepted credential without the required scope yields `403`: the API knows which credential it accepted, but that credential does not grant the requested operation.

Use JWTs when APIs benefit from verifying tokens locally and your system can tolerate permission changes taking effect with a delay. If an operator must be able to disable a credential promptly, the cost of looking up token status may be worth paying. That is a design decision about revocation, not a property you can add by signing with a stronger key.

**Key points**
- A valid signature verifies integrity under the trusted public key. It does not show that the bearer holds the signing key or that this API is the intended audience.
- Issuer and audience checks establish where a token came from and where it may be used.
- Scope is checked after authentication; it does not replace invoice-level authorization.

## Configure the Invoice API

Use `spring-boot-starter-webmvc` and `spring-boot-starter-security-oauth2-resource-server`. The first provides the servlet-based web application; the second brings in resource-server support and JWT decoding. The following Maven project uses the Spring Boot parent to manage dependency versions.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
                             https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>invoice-api</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-security-oauth2-resource-server</artifactId>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

Configure the trust policy in `src/main/resources/application.yml`. A JSON Web Key Set, or JWKS, is a document containing keys in JSON form. Here it contains the public keys Northwind uses to let APIs verify signatures. Supply the actual issuer and JWKS URL through the environment. The issuer must match the configured provider’s `iss` value; the JWKS address must be one you obtained from that provider, not from a token.

```yaml
spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: "${INVOICE_ISSUER_URI}"
          jwk-set-uri: "${INVOICE_JWK_SET_URI}"
          audiences:
            - invoice-api
```

Configuring both addresses gives Boot the JWKS location directly while retaining issuer validation. The decoder does not need issuer discovery, a metadata lookup used to find the key set address. This removes the discovery call, not the need to obtain public keys. Set the audience to the value your authorization server actually issues for this API.

Put the application in `src/main/java/com/example/invoices/InvoiceApplication.java`. Spring scans the application package for the security configuration and controller shown next.

```java
package com.example.invoices;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class InvoiceApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(InvoiceApplication.class, arguments);
    }
}
```

A `SecurityFilterChain` is an ordered set of servlet filters applied to matching requests. Configure one chain in `src/main/java/com/example/invoices/InvoiceSecurity.java`. This service accepts authentication only from a bearer token sent in the authorization header. It does not use a browser session or authentication cookie. `STATELESS` tells Spring Security not to create or use an HTTP session to obtain its security context, the object that holds the request’s authenticated identity.

```java
package com.example.invoices;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class InvoiceSecurity {

    @Bean
    SecurityFilterChain invoiceApi(HttpSecurity http) throws Exception {
        return http
                .sessionManagement(session -> session
                        .sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .csrf(AbstractHttpConfigurer::disable) // Header bearer tokens only.
                .authorizeHttpRequests(requests -> requests
                        .requestMatchers(HttpMethod.GET, "/invoices/{id}")
                        .hasAuthority("SCOPE_invoices.read") // Read scope, not just a valid token.
                        .anyRequest().denyAll())
                .oauth2ResourceServer(resourceServer ->
                        resourceServer.jwt(Customizer.withDefaults()))
                .build();
    }
}
```

Cross-site request forgery, or CSRF, exploits credentials that a browser attaches automatically. Disabling CSRF protection here is a decision about this chain’s credential transport, not an automatic consequence of using JWTs. If you later accept credentials from cookies or add browser login, revisit it. The final `denyAll()` also makes new routes opt in to access rather than inheriting a broad rule.

Put the controller in `src/main/java/com/example/invoices/InvoiceController.java`. It returns only a reference to a demo invoice, not invoice data. On a real read, pass the authenticated caller into the data-access policy and require a match between that caller’s permitted account and the invoice’s account before returning the record.

```java
package com.example.invoices;

import java.util.UUID;

import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class InvoiceController {

    @GetMapping("/invoices/{id}")
    public InvoiceReference getInvoice(
            @PathVariable("id") UUID invoiceId,
            @AuthenticationPrincipal Jwt accessToken) {
        return new InvoiceReference(invoiceId, accessToken.getSubject());
    }

    public record InvoiceReference(UUID invoiceId, String requestedBy) {
    }
}
```

The subject, `sub`, identifies the principal according to the issuer’s token contract. For a job it may identify a client rather than a person. The controller receives a validated `Jwt`; you do not decode the header again or treat `sub` by itself as evidence that the caller owns an invoice.

```mermaid
flowchart TD
    Q["GET invoice request"] --> B["Bearer authentication"]
    B -->|"Token rejected as invalid"| U["401 response"]
    B -->|"No token; continue anonymously"| P["Request authorization"]
    B -->|"Token authenticated"| P
    P -->|"Anonymous request denied"| U
    P -->|"Authenticated caller lacks read authority"| F["403 response"]
    P -->|"Read authority present"| C["Spring MVC dispatch"]
```
1. **GET invoice request** reaches **Bearer authentication** before controller dispatch.
2. **Bearer authentication** stops the request with a **401 response** if the token is rejected as invalid. If no token is present, the filter continues without authenticating.
3. **Request authorization** denies an anonymous request. `ExceptionTranslationFilter` invokes the authentication entry point, which sends a **401 response**.
4. For an authenticated caller, **Request authorization** checks for `SCOPE_invoices.read`. If it is absent, `ExceptionTranslationFilter` invokes the access-denied handler, which sends a **403 response**.
5. The required authority allows **Spring MVC dispatch**. MVC binds the invoice ID and resolves the validated JWT before invoking the controller.

**Key points**
- Configure the issuer, JWKS location, and audience as part of the API’s trust policy.
- Require `SCOPE_invoices.read` for this route and deny unmatched routes.
- A stateless header-only API and a cookie-authenticated browser application need different CSRF decisions.

## Under the Hood

Start with the two kinds of work implied by `.oauth2ResourceServer(...jwt(...))`. At application startup, Spring Boot can supply a `JwtDecoder` bean from the JWT properties because the application does not declare one itself. Spring Security builds the application’s `SecurityFilterChain` from `HttpSecurity`. For this JWT configuration it wires bearer-token authentication to a `JwtAuthenticationProvider` through a `ProviderManager`, an implementation of `AuthenticationManager`. These are shared configuration and processing objects, not objects rebuilt for every request.

During a request, the servlet container calls Spring Security through `DelegatingFilterProxy`. The delegate is `FilterChainProxy`, which selects the first matching `SecurityFilterChain`. Here there is one chain. `BearerTokenAuthenticationFilter` runs before the authorization decision. The diagram follows a request with a token that passes authentication; rejection paths are described immediately after it.

```mermaid
sequenceDiagram
    participant C as Chain
    participant F as Bearer filter
    participant M as Manager
    participant P as JWT provider
    participant D as Decoder
    C->>F: Invoke filter
    F->>M: Authenticate bearer token
    M->>P: Dispatch token
    P->>D: Decode and validate JWT
    D-->>P: Return validated JWT
    P-->>M: Return JWT authentication
    M-->>F: Return authentication
    F->>C: Continue with context
```
1. **Chain** invokes **Bearer filter**, the `BearerTokenAuthenticationFilter`. Its default header resolution uses `DefaultBearerTokenResolver` to extract the bearer credential. If there is none, the filter continues without authenticating.
2. **Bearer filter** wraps the credential in a `BearerTokenAuthenticationToken` and calls **Manager**. This token object carries the raw input and is not yet evidence of an authenticated caller.
3. **Manager**, the `ProviderManager`, dispatches that authentication request to **JWT provider**, the `JwtAuthenticationProvider` that supports bearer-token authentication.
4. **JWT provider** calls `decode` on **Decoder**, the `JwtDecoder` used by this application. This is where parsing, signature verification, and claims validation happen.
5. **Decoder** returns a validated `Jwt` to **JWT provider**. The object exposes headers and claims, including the audience and subject.
6. **JWT provider** uses `JwtAuthenticationConverter` and returns a `JwtAuthenticationToken` to **Manager**. Its scope converter reads `scope` or `scp` and prefixes scope values with `SCOPE_`, making `invoices.read` available as `SCOPE_invoices.read`.
7. **Manager** returns that authentication to **Bearer filter**. The raw credential submitted at the start has been replaced as the request’s identity by an authenticated result containing a principal and a collection of authorities.
8. **Bearer filter** stores the authentication in a `SecurityContext` through `SecurityContextHolder` and continues **Chain**. Later filters can check the authorities without decoding the token again.

`NimbusJwtDecoder` uses Nimbus’s JWT processing to parse the signed token and verify it. Signature verification uses a key selected from the configured JWKS, with the decoder’s allowed signing algorithms constraining what it accepts. A `kid` helps select among keys; it does not make an untrusted key trustworthy. The decoder can reuse cached key material across requests. After cryptographic verification, Spring’s token validators evaluate claims, including the configured issuer and audience and the applicable time checks. `exp` limits how long an access token is usable, and `nbf`, when present, specifies when it becomes usable. Make sure your issuer supplies an expiration; checking a timestamp does not mean every timestamp claim is mandatory.

A malformed or invalid JWT fails before the provider creates an authenticated result. For a JWT rejected as invalid, `BearerTokenAuthenticationFilter` invokes the failure handler, which starts a challenge through `BearerTokenAuthenticationEntryPoint` and sets `WWW-Authenticate`. If JWKS retrieval fails and no usable key is cached, verification cannot complete. When the decoder reports a `JwtException` other than `BadJwtException`, `JwtAuthenticationProvider` wraps it in `AuthenticationServiceException`, which the default failure handler rethrows rather than turning it into an invalid-token challenge.

After a successful authentication, `AuthorizationFilter` evaluates the request rule against the authorities in the context. If authorization fails, `ExceptionTranslationFilter` routes the result to an authentication entry point for an unauthenticated request or an access-denied handler for an authenticated one. If authorization succeeds, Spring MVC dispatches to `InvoiceController`. The `@AuthenticationPrincipal` argument resolves to the principal in the authenticated result, the `Jwt` in this example.

For the synchronous controller shown here, these operations run on the servlet request thread. `SecurityContextHolder` uses thread-local storage by default: that thread can read the context as it proceeds through the filters and controller. Spring Security clears the context when request processing leaves the security chain. The decoder and key cache can outlive requests, but the authenticated context does not. On the next request, the API verifies the signature and checks the claims again, even if it reuses the same cached public key.

### See It Yourself

Run the application with the issuer and key set variables already set. Enable Spring Security debug logging locally, not as a substitute for tracing a production incident.

```bash
mvn spring-boot:run \
  -Dspring-boot.run.arguments=--logging.level.org.springframework.security=DEBUG
```

Set breakpoints at `ProviderManager.authenticate`, `JwtAuthenticationProvider.authenticate`, `NimbusJwtDecoder.decode`, and `AuthorizationFilter.doFilter`. With an accepted token, the first three are reached in that order, then authorization runs. With no token, the first three are skipped. Authorization denies the anonymous request, and `ExceptionTranslationFilter` invokes the authentication entry point. With a token that fails decoding, authorization is not reached. Compare those paths without logging the raw credential.

**Key points**
- Startup wires the chain, provider, and decoder; requests supply the credentials and produce the authenticated identities.
- The decoder verifies signatures and validates claims before Spring converts scopes into authorities.
- Public keys can be reused across requests; a request’s authenticated context is cleared afterward.

## Plan for Failures in Production

The most dangerous configuration error often returns `200`, not `500`. Suppose Northwind’s reporting API has a token containing `invoices.read` for its invoice exports. The token is signed with the same keys and issued by the same authorization server, but its audience is `reporting-api`. The invoice API should reject it during authentication, even though the string used for the scope looks right.

Here is the wrong `application.yml` for that policy. The omitted audience is the defect.

```yaml
spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: "${INVOICE_ISSUER_URI}"
          jwk-set-uri: "${INVOICE_JWK_SET_URI}"
          # Wrong: no required audience for the invoice API.
```

The correct configuration makes the intended recipient explicit. A valid signature and matching issuer are still required; `audiences` adds a check rather than replacing either of them.

```yaml
spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: "${INVOICE_ISSUER_URI}"
          jwk-set-uri: "${INVOICE_JWK_SET_URI}"
          audiences:
            - invoice-api # Required recipient.
```

Another tempting shortcut is changing the rule from `.hasAuthority("SCOPE_invoices.read")` to `.authenticated()`. A token for `invoice-api` that grants only `invoices.write` would then get through the read rule. The right rule, shown in `InvoiceSecurity`, checks the read authority explicitly. Decide separately whether write implies read. Neither the token decoder nor Spring Security infers a hierarchy from those names.

Key rotation is another place where a configuration that passed a quiet test can fail under traffic. Publish a new public key before the issuer starts signing with it. Keep the old public key published long enough for tokens signed with the old private key to stop being acceptable, including any clock tolerance. That overlap is for planned rotation; a compromised key calls for incident response, not a wait for normal expiry.

```mermaid
flowchart TD
    V["Signature verification"] --> K["Look for a usable key"]
    K -->|"Key cached"| L["Verify locally"]
    K -->|"Key needs fetching"| J["Fetch JWKS"]
    J -->|"Appropriate key obtained"| L
    J -->|"Fetch fails or key missing"| X["Reject authentication"]
```
1. **Signature verification** first needs a public key compatible with the token and decoder policy; **Look for a usable key** represents that selection.
2. If compatible key material is cached, **Verify locally** uses it without an issuer request. Finding a key is not proof the signature is valid; verification still takes place.
3. When the decoder needs key material it does not have, **Fetch JWKS** obtains the document from the configured provider address.
4. If **Fetch JWKS** obtains an appropriate key, **Verify locally** checks the token using that key. Claims validation still follows successful signature verification.
5. If the retrieval fails or yields no usable key, **Reject authentication** prevents the request from reaching application code. The API must not accept the unverified token to preserve availability.

A cold rollout can cause many application instances to need keys at once. During a key rotation or outage, synchronous key retrieval can add latency on servlet threads just as traffic rises. Warm instances may continue serving tokens signed by cached keys while cold instances reject the same requests. Monitor key retrieval errors and latency separately from bad credentials, compare failure rates by instance, and rehearse a cold start and a rotation against a test issuer. Do not put token strings, authorization headers, or arbitrary `kid` values into metric labels.

Token lifetime is its own trade-off. If you grant a token ten minutes of validity, removing a user’s permission from the issuer will not necessarily stop the API from accepting a token issued a minute ago. Choose lifetimes based on how long stale permission can safely persist. For routes that must honor revocation sooner, consider a design that checks current authorization rather than assuming a successful local signature check is enough.

**Key points**
- An accepted token for a sibling API is a trust-boundary failure; test the audience explicitly.
- Publish new keys ahead of use and retain old keys during planned rotation.
- A JWKS outage can affect cold and warm instances differently.
- Short token lifetimes limit stale access but do not provide immediate revocation.

## What an OAuth 2.0 Resource Server Is NOT

```mermaid
flowchart LR
    C["Client"] -->|"Requests a token from"| I["Authorization server"]
    I -->|"Returns tokens to"| C
    C -->|"Sends the access token to"| A["Resource server"]
    A -->|"Checks the requested record with"| O["Invoice access policy"]
```
1. **Client** requests a token from **Authorization server**. That server handles the client’s grant and, when the flow requires it, user authentication.
2. **Authorization server** returns tokens to **Client**. What it returns depends on the selected flow; a client may receive credentials that are not meant for the invoice API.
3. **Client** sends the access token to **Resource server**. The invoice API is responsible for accepting only the access tokens covered by its trust policy.
4. Once the caller passes the route rule, **Resource server** uses **Invoice access policy** to decide whether the caller can see the requested invoice. That is an application decision about the record, not a step in verifying the digital signature.

### Not an Authorization Server

Adding resource-server support does not add login, a token endpoint, or token refresh. When an access token expires, the client obtains a replacement through the authorization server. The invoice API rejects the token once its expiration falls outside the decoder’s allowed clock tolerance. Do not fix expiration failures by teaching the invoice API to mint tokens or collecting user passwords there.

### Not an Identity-Token Consumer

An OpenID Connect ID token tells a client application about a user’s authentication. An access token is the credential the API accepts. Both can be signed JWTs from the same issuer. Signing and decoding alone cannot tell you that a token was issued for API access. Keep the API audience distinct from the client’s identity-token audience, and apply any access-token type or claims requirements in your issuer’s contract. Do not send an ID token in place of an access token.

### Not an Invoice Ownership Check

`SCOPE_invoices.read` can admit two customers to the same route. It does not entitle either customer to retrieve the other’s invoice. In a real handler, restrict the read by both invoice ID and the account the caller is permitted to access. Derive account permission from trusted identity and application policy, not from a customer-supplied header. Decide whether an inaccessible invoice should be indistinguishable from a nonexistent invoice so the endpoint does not disclose the record’s existence.

**Key points**
- The authorization server issues tokens; the resource server validates access tokens and enforces API rules.
- An ID token is for the client application, not a substitute bearer credential for the API.
- A route-level scope and a record-level access decision solve different problems.

## Putting It All Together

Run the invoice API with the real issuer and JWKS URL. For a controlled test issuer, prepare three access tokens: one for `invoice-api` with `invoices.read`, one for `invoice-api` that lacks the read scope, and one for `reporting-api` that has the read scope. Use credentials issued for a test environment and do not paste them into scripts or shell history.

The shell example expects the three token variables to be populated. It uses temporary shell variables to illustrate the requests; expanded arguments may be visible to other local processes, so use this only in an isolated development environment. The local HTTP endpoint is for the exercise, not for sending real bearer credentials over a network.

```bash
invoice_url='http://localhost:8080/invoices/78c52b7a-0f23-4ac9-9476-88b8f9a428f1'

status() {
  curl --silent --show-error --output /dev/null \
    --write-out '%{http_code}\n' "$@" "$invoice_url"
}

status                                                   # 401: no token.
status --header "Authorization: Bearer ${READ_TOKEN}"     # 200: intended API and scope.
status --header "Authorization: Bearer ${NO_READ_TOKEN}"  # 403: valid token, wrong scope.
status --header "Authorization: Bearer ${REPORT_TOKEN}"   # 401: wrong audience.
```

```mermaid
flowchart TD
    G["Invoice read"] --> T["Bearer authentication outcome"]
    T -->|"No token or token rejected as invalid"| U["401"]
    T -->|"Token authenticated"| S["Read scope granted"]
    S -->|"No"| F["403"]
    S -->|"Yes"| D["Demo handler returns 200"]
```
1. **Invoice read** enters the security chain, which determines the **Bearer authentication outcome**.
2. A missing token is challenged at authorization. A token with an invalid signature, the wrong audience, or an expiration beyond the allowed clock tolerance is rejected during authentication. These cases return **401** without using the token’s scopes.
3. If the token is accepted, the authorization rule asks whether **Read scope granted** is true for this identity.
4. If the read scope is absent, the request returns **403** before the controller runs.
5. If the read scope is present, **Demo handler returns 200** with the invoice reference. A production handler would still check record access before returning invoice data.

Automate both kinds of checks. A test that supplies a pre-authenticated JWT principal can show that the route rule distinguishes a read authority from a write authority, but it cannot show that your decoder rejects a signed token for `reporting-api`. Send actual signed bearer tokens through the chain in a separate test using controlled signing keys and a test JWKS endpoint. Validate the expected audience, a wrong issuer, an expired token, an invalid signature, and a key rotation in which both old and new tokens work during the intended overlap.

The review question for this API is simple: *What evidence must the caller provide before it gets invoice data?* The credential must come from the trusted issuer, be signed with an accepted key, be usable at the time of the request, and name this API. It must then grant invoice reading, and the application must authorize the particular invoice. Keep those checks separate so you can test each one and tell which one failed in production.

**Key points**
- Test missing credentials, wrong audience, missing scope, and successful access as distinct cases.
- Run verification tests with signed bearer tokens; injecting an identity only tests what happens after authentication.
- Gate invoice data on both the route permission and the caller’s access to the requested record.
