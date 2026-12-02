# JWT Structure and Pitfalls

At 9:15 on Monday, the Billing API starts accepting access tokens from a second application. The two applications use the same identity service, so the tokens carry signatures made with the same key. The deployment passes its smoke test: a token issued for Billing can still read an invoice.

Then a developer sends a token intended for the Reporting API to Billing. The signature is valid, and the token contains a permission named `invoices.read`. Billing returns the invoice. Neither the signing key nor the token was altered. Billing checked who signed the token, but not which API was supposed to accept it.

The team adds that missing check. A Reporting token now fails even when it has the same permission name. Billing also checks the token’s time limits and keeps a separate rule for whether the caller can read a particular invoice.

The distinction matters during incidents, too. A signed token can still disclose anything written inside it. And if someone copies a valid token, its signature does not stop them from using it. These are different problems with different fixes.

**A JSON Web Token (JWT) is a compact, URL-safe way to carry named JSON values called claims, with a signature, a message authentication code, or encryption protecting it when the chosen format provides that protection.**

## Read the Three Parts

A *claim* is a statement made by the token’s issuer. For example, `sub` identifies the subject, and `aud` names the audience: the service or services meant to accept the token. A claim is not true just because you can read it. In this lesson, Billing accepts only signed JWTs as access tokens, which are credentials presented to an API.

A JWT carried as a compact JSON Web Signature (JWS) has three parts separated by periods: `header.payload.signature`. The header describes how the token is protected. The payload contains the claims. For an ordinary signed JWT, the first two parts encode JSON using Base64url, a reversible encoding that uses URL-safe characters. The third part encodes the signature bytes. A JWT carried as a compact JSON Web Encryption (JWE) has five parts instead; it is not the format Billing accepts here.

```mermaid
flowchart LR
    H["Encoded header"] --> I["Signing input"]
    P["Encoded payload"] --> I
    I --> S["Encoded signature"]
    I --> T["Compact token"]
    S --> T
```
1. The **Encoded header** is the first part. It must contain `alg`, the algorithm identifier. It can also contain `kid`, a key identifier that helps the verifier select a key.
2. The **Encoded payload** is the second part. It holds the claims. Billing requires those claims to include an intended audience and an expiration time.
3. The **Signing input** joins those first two parts with a literal period. The signature covers those exact encoded bytes, not a JSON object reconstructed later.
4. The signer uses its signing key and the signing input to produce the **Encoded signature**.
5. The **Compact token** appends a second period and the encoded signature to the signing input. This is the string a client sends to the API.

Suppose Billing receives a JWT whose decoded payload looks like this. The example documents the issuer’s claim names; it is not a credential.

```json
{
  "iss": "https://identity.example.com",
  "sub": "account-214",
  "aud": ["billing-api"],
  "exp": 1796127300,
  "nbf": 1796127000,
  "iat": 1796127000,
  "jti": "token-7f3a",
  "scope": "invoices.read"
}
```

`iss` identifies the issuer. `sub` identifies the subject within that issuer’s namespace; the pair is a better identity key than `sub` alone when more than one issuer is involved. `exp` is the expiration time, `nbf` is the earliest time the token may be used, and `iat` is the issuance time. These values are seconds since the Unix epoch, not Java’s epoch milliseconds. `jti` is a token identifier. It does not make the token single-use. Here, `scope` is a space-delimited set of permissions granted by the issuer.

The header might declare `RS256`, which is an RSA signature algorithm using SHA-256. The issuer signs with a private key and Billing verifies with a public key. The public key cannot be used to sign new tokens. With a shared-secret algorithm such as `HS256`, by contrast, every service that can verify with that secret can also create tokens. That difference matters when the issuer and the APIs are run by different teams or have different exposure to compromise.

The header’s `alg` is a statement about the token, not permission to choose Billing’s security policy. Billing selects its allowed algorithm in configuration. Likewise, `kid` is a lookup hint within a trusted set of keys, not proof of who supplied the key. A matching identifier from some other key set is irrelevant.

For a local demonstration, this Java program decodes the header and payload of an unsigned fixture. The fixture cannot log in to Billing. The example deliberately performs no verification.

```java
package com.example.billing;

import java.nio.charset.StandardCharsets;
import java.util.Base64;

public final class JwtPartsDemo {

    private JwtPartsDemo() {
    }

    public static void main(String[] args) {
        String fixture = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJhY2NvdW50LTIxNCJ9.";
        String[] parts = fixture.split("\\.", -1);
        if (parts.length != 3) {
            throw new IllegalArgumentException("Expected three compact parts");
        }

        System.out.println(decodePart(parts[0]));
        System.out.println(decodePart(parts[1]));
    }

    private static String decodePart(String value) {
        byte[] bytes = Base64.getUrlDecoder().decode(value);
        return new String(bytes, StandardCharsets.UTF_8);
    }
}
```

It prints `{"alg":"none"}` and `{"sub":"account-214"}`. In other words, the program can read a plausible account identifier from a token with no signature at all. Use this distinction when debugging: decoding helps you inspect a synthetic fixture; it does not tell you whether to accept a request. Do not paste real credentials into web-based decoders.

**Key points**
- Base64url makes bytes easy to transport; it does not encrypt them.
- A JWS signature covers the original encoded header and payload.
- `alg` and `kid` are inputs to verification, not sources of trust.
- Claims become usable only after verification and validation against the API’s policy.

## Set the Acceptance Rules

Billing needs two decisions. First, is this token an acceptable credential for Billing? Second, does the authenticated caller have permission to perform the requested operation? Spring Security calls the first decision *authentication* and the second *authorization*. A resource server is an API that accepts access tokens and makes those decisions before exposing a protected resource.

```mermaid
flowchart TD
    T["Bearer token"] --> V{"Signature and claim checks"}
    V -->|Invalid token| U["401 Unauthorized"]
    V -->|Verification service failure| E["Server-side authentication error"]
    V -->|Token accepted| A{"Invoice read scope?"}
    A -->|No| F["403 Forbidden"]
    A -->|Yes| R["Check invoice access"]
```
1. The **Bearer token** is the credential in the request. A bearer credential can be used by whoever possesses it.
2. **Signature and claim checks** verify the signature and apply Billing’s issuer, audience, time, and required-claim rules. An invalid token receives **401 Unauthorized**. A failed JWKS fetch can surface as a **server-side authentication error** instead; it does not establish that the token itself is invalid.
3. A valid credential reaches **Invoice read scope?**, which checks the permissions from the accepted token. If `invoices.read` is missing, the caller is authenticated but receives **403 Forbidden**.
4. If the caller has the scope, **Check invoice access** asks whether that caller may read the specific invoice. The scope opens the operation; it does not grant access to every invoice.

Start with the wrong acceptance rule. This decoder restricts the signing algorithm and validates the issuer and standard timestamps. It still forgets to check the recipient. If Billing and Reporting use the same issuer and key set, Billing can accept a Reporting token that satisfies those other rules. The class below is a teaching example, not a bean to install.

```java
package com.example.billing;

import org.springframework.security.oauth2.jose.jws.SignatureAlgorithm;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtValidators;
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder;

public final class IssuerOnlyDecoder {

    private IssuerOnlyDecoder() {
    }

    public static JwtDecoder create(String jwkSetUri, String issuer) {
        NimbusJwtDecoder decoder = NimbusJwtDecoder.withJwkSetUri(jwkSetUri)
                .jwsAlgorithm(SignatureAlgorithm.RS256)
                .build();
        decoder.setJwtValidator(JwtValidators.createDefaultWithIssuer(issuer)); // No audience check.
        return decoder;
    }
}
```

Billing gets its verification keys from a configured JSON Web Key Set (JWKS), a JSON document containing keys and their metadata. It never takes the key-set location from a bearer token. For a Boot application with `spring-boot-starter-webmvc` and `spring-boot-starter-security-oauth2-resource-server`, the following `application.yml` supplies the values the example uses. Replace the example issuer and endpoint with the corresponding values from your identity service.

```yaml
billing:
  jwt:
    issuer: "https://identity.example.com"
    jwk-set-uri: "https://identity.example.com/oauth2/jwks"
    audience: "billing-api"
```

Compose the checks rather than replacing issuer and time validation with an audience check. In this example, Billing’s issuer contract also requires an expiration and a nonblank subject. The standard timestamp checks and the presence requirement are separate: checking whether an expiration is in the past is not the same as requiring one. A missing `nbf` is allowed; if it is present, the default validators check it.

```java
package com.example.billing;

import java.util.List;

import org.springframework.security.oauth2.core.OAuth2Error;
import org.springframework.security.oauth2.core.OAuth2TokenValidator;
import org.springframework.security.oauth2.core.OAuth2TokenValidatorResult;
import org.springframework.security.oauth2.jwt.Jwt;

public final class BillingTokenClaims implements OAuth2TokenValidator<Jwt> {

    private final String audience;

    public BillingTokenClaims(String audience) {
        this.audience = audience;
    }

    @Override
    public OAuth2TokenValidatorResult validate(Jwt jwt) {
        List<String> audiences = jwt.getAudience();
        if (audiences == null || !audiences.contains(this.audience)) {
            return invalid("Token audience does not include this API");
        }
        if (jwt.getExpiresAt() == null) {
            return invalid("Token expiration is required");
        }
        String subject = jwt.getSubject();
        if (subject == null || subject.isBlank()) {
            return invalid("Token subject is required");
        }
        return OAuth2TokenValidatorResult.success();
    }

    private static OAuth2TokenValidatorResult invalid(String description) {
        return OAuth2TokenValidatorResult.failure(
                new OAuth2Error("invalid_token", description, null));
    }
}
```

Wire the validator into the decoder and set the endpoint rule separately. Spring Security’s default JWT authority converter maps the example’s `scope` value to an authority named `SCOPE_invoices.read`. An *authority* is a permission label the authorization layer can check. This example protects only the invoice read routes and denies unmatched requests; it does not implement invoice ownership.

```java
package com.example.billing;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.oauth2.core.DelegatingOAuth2TokenValidator;
import org.springframework.security.oauth2.jose.jws.SignatureAlgorithm;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtValidators;
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class BillingSecurityConfiguration {

    private final String issuer;
    private final String jwkSetUri;
    private final String audience;

    public BillingSecurityConfiguration(
            @Value("${billing.jwt.issuer}") String issuer,
            @Value("${billing.jwt.jwk-set-uri}") String jwkSetUri,
            @Value("${billing.jwt.audience}") String audience) {
        this.issuer = issuer;
        this.jwkSetUri = jwkSetUri;
        this.audience = audience;
    }

    @Bean
    JwtDecoder billingJwtDecoder() {
        NimbusJwtDecoder decoder = NimbusJwtDecoder.withJwkSetUri(this.jwkSetUri)
                .jwsAlgorithm(SignatureAlgorithm.RS256)
                .build();
        decoder.setJwtValidator(new DelegatingOAuth2TokenValidator<>(
                JwtValidators.createDefaultWithIssuer(this.issuer),
                new BillingTokenClaims(this.audience))); // Add checks without losing the defaults.
        return decoder;
    }

    @Bean
    SecurityFilterChain billingFilterChain(HttpSecurity http, JwtDecoder decoder)
            throws Exception {
        return http
                .sessionManagement(session ->
                        session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .authorizeHttpRequests(requests -> requests
                        .requestMatchers(HttpMethod.GET, "/invoices", "/invoices/**")
                        .hasAuthority("SCOPE_invoices.read")
                        .anyRequest().denyAll())
                .oauth2ResourceServer(resource -> resource
                        .jwt(jwt -> jwt.decoder(decoder)))
                .build();
    }
}
```

Using `contains` for `aud` allows a token intentionally issued for both Billing and Reporting. If the issuer contract calls for a token dedicated to Billing, require a single audience instead. Choose that rule with the issuer team. Otherwise, the code can enforce a rule the issuer cannot meet, or accept a token the issuer never meant to share between APIs.

**Key points**
- A valid signature does not establish that your API is an intended recipient.
- Configure the issuer, key source, and allowed algorithm independently of token content.
- Require claims that your API depends on; validating a present value does not require its presence.
- Keep token acceptance, scope checks, and per-invoice authorization separate.

## Under the Hood

At startup, Spring constructs `BillingSecurityConfiguration` with the three configured strings. `NimbusJwtDecoder.withJwkSetUri(...)` returns a builder. After the algorithm is configured, `build()` constructs the decoder around a Nimbus `JWTProcessor`. The processor is configured to select keys from the specified key source and to verify signatures using the configured algorithm. The call to `setJwtValidator(...)` installs the claim validators Spring will run after Nimbus processes a token. This wiring builds a verifier, not a table of authenticated users.

The resource-server configuration contributes a `BearerTokenAuthenticationFilter` and a `JwtAuthenticationProvider` to the security setup. The filter extracts the credential from the HTTP request. The provider authenticates that credential by calling the decoder and converting the accepted claims into an authentication result. The endpoint rule is configured separately and runs later.

```mermaid
sequenceDiagram
    participant Filter as Bearer filter
    participant Manager as Provider manager
    participant Provider as JWT provider
    participant Decoder as JWT decoder
    participant Nimbus as Nimbus processor
    Filter->>Manager: Authenticate bearer token
    Manager->>Provider: Authenticate token
    Provider->>Decoder: Decode and validate
    Decoder->>Nimbus: Process signed JWT
    Nimbus-->>Decoder: Return verified claims
    Decoder-->>Provider: Return validated Jwt
    Provider-->>Manager: Return JWT authentication
    Manager-->>Filter: Return authentication
    Note over Filter: Set request security context
```
1. The **Bearer filter** resolves the bearer value from the request and wraps it in a `BearerTokenAuthenticationToken`. It sends that unauthenticated credential to the **Provider manager**.
2. The **Provider manager**, Spring Security’s `ProviderManager`, selects the **JWT provider** because `JwtAuthenticationProvider` supports that credential type.
3. The **JWT provider** calls `decode` on the **JWT decoder**, the configured `NimbusJwtDecoder`.
4. The **JWT decoder** parses the compact token and passes the signed JWT to the **Nimbus processor**. Nimbus selects verification keys from the configured source and verifies the signature using the original encoded signing input.
5. The **Nimbus processor** returns **verified claims** to the **JWT decoder**. Signature verification has succeeded at this point, but Billing’s claim policy has not yet accepted the token.
6. The **JWT decoder** creates a Spring `Jwt` holding the token value, headers, and claims. It runs the configured validators and returns the **validated Jwt** only on success.
7. The **JWT provider** uses its JWT authentication converter to map the validated scope to authorities and returns **JWT authentication** to the **Provider manager**.
8. The **Provider manager** returns the **authentication** to the **Bearer filter**. The filter sets it in a **request security context**, which is Spring Security’s container for the current request’s identity. Later authorization reads that identity and its authorities.

On a typical synchronous servlet request, this work runs on the servlet request thread. The token is a string, decoded claims and headers are represented as maps, and authorities are a collection attached to the authentication result. The maps do not confer trust; the order of the checks does. With the default security-context strategy, the context is associated with the current thread during request processing and cleared when the filter chain unwinds. `STATELESS` means Spring Security does not use the HTTP session to recover that identity on the next request. The next bearer request is verified again.

When the cached key set contains a suitable key, verification normally needs no network call. When keys need to be fetched, the remote key lookup can add network time to processing on the request path. A successful lookup makes public verification keys available for later requests; it does not cache the answer to whether a particular token is valid. The clock is still consulted for time checks, and endpoint authorization still runs.

The failure path stops at the first stage that cannot proceed. An invalid compact token or failed signature does not produce a validated `Jwt`. If the signature succeeds but `BillingTokenClaims` rejects the audience, `decode` fails before the provider can map scopes. That is why an otherwise readable Reporting token with `invoices.read` never reaches Billing’s scope check. A valid Billing token without the scope follows the successful authentication path, then fails authorization.

### See It Yourself

In a local environment, set breakpoints at `BearerTokenAuthenticationFilter.doFilterInternal`, `JwtAuthenticationProvider.authenticate`, `NimbusJwtDecoder.decode`, and `BillingTokenClaims.validate`. Send a signed test token with a Billing audience, then send a separately signed test token with a Reporting audience. Keep the issuer, key, time window, and scope the same in both fixtures. The second token reaches `validate` but never returns an authenticated identity. If you edit the first token’s payload without signing it again, it fails earlier: your claim validator is never reached.

For a view of the security chain without stepping through the debugger, add the following to a local profile. Use synthetic credentials and avoid enabling diagnostic logging as a substitute for safe production telemetry.

```yaml
logging:
  level:
    org.springframework.security: DEBUG
```

**Key points**
- Startup assembles the verifier and filter chain; requests supply the token and trigger verification.
- Signature verification precedes application claim validation and authority conversion.
- Caching public keys avoids a fetch on the normal path; it does not bypass per-request checks.
- A rejected audience fails authentication before the endpoint’s scope rule runs.

## Handle Rotation, Clocks, and Load

*Key rotation* is replacing a signing key without breaking tokens that were legitimately issued with the previous key. Give each new key a distinct `kid`, publish its public key before signing with it, and keep the previous public key available while Billing can still legitimately accept tokens signed with it. Account for both token lifetime and *clock skew*, the small tolerance that covers a difference between the issuer’s and verifier’s clocks. Verify the rollout through the caches and deployments that actually serve traffic, not just by checking the issuer’s key endpoint.

```mermaid
flowchart LR
    A["Publish new public key"] --> B["Confirm Billing sees both keys"]
    B --> C["Sign with new key"]
    C --> D["Wait out old tokens"]
    D --> E["Remove old public key"]
```
1. **Publish new public key** adds the new verification key to the key set while keeping the old one available. No clients need to switch credentials yet.
2. **Confirm Billing sees both keys** checks that Billing instances can verify suitable test tokens signed by either key. The issuer publishing the key does not guarantee every verifier can retrieve it.
3. **Sign with new key** moves issuance to the new private key and identifies the corresponding public key with the new `kid`.
4. **Wait out old tokens** allows already-issued credentials to expire, including any configured acceptance tolerance. Time this interval from the last issuance using the old key.
5. **Remove old public key** ends normal verification with the old key as verifiers pick up the updated set. Removing a key from the endpoint does not instantly remove copies in caches.

Rotation for a suspected key compromise is different. Waiting out the usual overlap also leaves time for someone holding the old private key to sign tokens. Decide how to stop trusting that key across all verifiers, including instances holding cached copies. That may interrupt legitimate requests, which is a reason to rehearse the procedure separately from routine rotation.

Time checks can also fail differently across a fleet. A machine with a clock that runs fast can reject a token other machines still accept. One that runs slow can accept a token longer than intended. Synchronize clocks and test the policy around `exp` and `nbf`, not just a token comfortably inside its time window. A large tolerance hides clock drift at the cost of a longer acceptance window. The issuance time `iat` is not an expiration check; if your policy limits a token’s age from issuance, that is an additional rule.

Under load, distinguish cryptographic work from remote key retrieval. The decoder attempts to parse each bearer token it receives. It checks the signature only if parsing and algorithm and key selection succeed. Cold instances or a key change can add a remote fetch. If that fetch stalls, request threads can wait on the dependency while new work arrives. Restrict request-header sizes at the edge and server, set bounded timeouts for remote key retrieval, and test behavior when the key service is down. Do not assume a stream of unfamiliar `kid` values is free: cache refresh and lookup behavior matter when estimating what the issuer and API must absorb.

Use bounded categories for metrics: malformed token, key retrieval failure, signature rejected, claims rejected, and insufficient authority. Do not tag a metric with arbitrary `kid` or `sub` values; a flood of distinct values can produce a flood of time series. Do not record authorization headers or JWT payloads in logs, traces, or exception reports. During a rotation, a rise in key retrieval failures calls for a different response than a rise in audience rejections after a client deployment.

**Key points**
- Publish and verify a new public key before issuing tokens that depend on it.
- Routine rotation and emergency removal of trust are different procedures.
- Test expiration and not-before boundaries with a controlled clock.
- Keep key retrieval bounded and observe failures without collecting credentials.

## What JWT Is NOT

```mermaid
flowchart TD
    T["Valid signed JWT"] --> P["Payload remains readable"]
    T --> R["Copied token can be replayed"]
    T --> A["Invoice access still needs a check"]
```
1. A **Valid signed JWT** can satisfy the signature and all of Billing’s claim checks. That result establishes an accepted credential, not every other security property an application needs.
2. **Payload remains readable** because the signature detects changes without concealing the claims.
3. **Copied token can be replayed** because Billing accepts bearer credentials. A second sender can submit the same string unless a separate control prevents its use.
4. **Invoice access still needs a check** because the scope grants an operation, not a decision about the ownership or tenancy of a particular invoice.

### Not a Secret Envelope

A signed JWT is not an encrypted JWT. If the issuer adds a customer’s tax identifier to a signed payload, anyone who receives or steals the token can decode it without a key. TLS protects the token on the wire between TLS endpoints; it does not stop a receiving application or a proxy that terminates TLS from recording it. Prefer leaving private data out of tokens. If Billing needs that data, it can retrieve it from a source with access controls, accepting the cost of a local query or service call.

### Not Proof of Possession or Immediate Revocation

A *replay* is reuse of a previously obtained credential. A copied bearer token with a valid signature still passes the same verification steps. A `jti` makes the credential easier to identify, not harder to copy. Making that identifier single-use would require the verifier to record and check its use atomically, and it would break clients that legitimately reuse the token for concurrent API requests.

Likewise, logging out does not rewrite a signed token already held by Billing or anyone else. If the system must stop accepting particular credentials before expiration, it needs an additional control, such as a shared revocation check or an opaque token whose current status is checked with the issuer. A *revocation check* looks for credentials that have been withdrawn. It gives the system an earlier stop mechanism but adds state, lookup cost, and a decision about what to do when that dependency is unavailable.

### Not an Invoice Access Decision

Suppose `account-214` has `invoices.read`, but invoice `inv-9001` belongs to `account-509`. The first account’s token is still valid, and the route’s scope requirement is still met. The application must constrain the lookup to invoices the caller may see, for example by querying with both the invoice identifier and the authenticated account or tenant. A signature does not turn a path parameter into an authorized resource identifier.

The same distinction applies over time. A token can faithfully describe a permission the issuer granted five minutes ago, while Billing’s membership records say the user lost access a minute ago. Decide which decisions can rely on permission claims until expiration and which need current application data.

**Key points**
- Signing protects integrity; it does not hide claims.
- A bearer token remains usable by anyone who copies it until an acceptance rule stops it.
- Immediate withdrawal requires a control beyond local signature verification.
- A scope does not establish ownership, tenant membership, or access to a specific record.

## Putting It All Together

Test the boundary that Billing actually relies on: the decoder must accept a correctly signed token and reject an equally well-signed token for Reporting. That second test isolates the audience check. A corrupted signature would fail too early and give you no evidence that audience validation works.

```mermaid
flowchart TD
    A["Signed test fixture"] --> B{"Billing accepts token?"}
    B -->|No| C["Assert 401"]
    B -->|Yes| D{"Scope permits read?"}
    D -->|No| E["Assert 403"]
    D -->|Yes| F["Assert invoice access policy"]
```
1. A **Signed test fixture** is an access token created with a test signing key whose public key is available to the test resource server. Each case changes only the input it intends to exercise.
2. **Billing accepts token?** runs the real signature and claim checks. **Assert 401** covers a token Billing cannot authenticate, such as a correctly signed token with the wrong audience.
3. **Scope permits read?** runs only for an accepted token. **Assert 403** covers a Billing token whose authorities do not permit invoice reads.
4. **Assert invoice access policy** checks what happens after both gates pass. Use one invoice the caller may read and one they may not; the latter must never return protected invoice data.

A small unit test makes the intended audience and required-claim policy easy to inspect. These tests construct Spring `Jwt` objects directly. That isolates `BillingTokenClaims`; it does not exercise signature verification or the default timestamp validator.

```java
package com.example.billing;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.time.Instant;
import java.util.List;

import org.junit.jupiter.api.Test;
import org.springframework.security.oauth2.jwt.Jwt;

class BillingTokenClaimsTest {

    private final BillingTokenClaims validator = new BillingTokenClaims("billing-api");

    @Test
    void acceptsBillingAudience() {
        Jwt token = tokenFor("billing-api")
                .expiresAt(Instant.parse("2026-12-01T12:15:00Z"))
                .build();

        assertFalse(this.validator.validate(token).hasErrors());
    }

    @Test
    void rejectsReportingAudience() {
        Jwt token = tokenFor("reporting-api")
                .expiresAt(Instant.parse("2026-12-01T12:15:00Z"))
                .build();

        assertTrue(this.validator.validate(token).hasErrors());
    }

    @Test
    void rejectsMissingExpiration() {
        Jwt token = tokenFor("billing-api").build();

        assertTrue(this.validator.validate(token).hasErrors());
    }

    private static Jwt.Builder tokenFor(String audience) {
        return Jwt.withTokenValue("fixture-only")
                .header("alg", "RS256")
                .subject("account-214")
                .audience(List.of(audience));
    }
}
```

Then exercise the real filter chain with signed fixtures. For a local API with an invoice endpoint and a test key source, the following commands show the requests to send. Supply short-lived local test tokens through the named environment variables. The third request must use a token for Billing that omits `invoices.read`, not a token with the wrong audience.

```bash
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer ${BILLING_TOKEN:?set a signed Billing test token}" \
  http://localhost:8080/invoices/inv-9001

curl -sS -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer ${REPORTING_TOKEN:?set a signed Reporting test token}" \
  http://localhost:8080/invoices/inv-9001

curl -sS -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer ${NO_SCOPE_TOKEN:?set a signed Billing token without read scope}" \
  http://localhost:8080/invoices/inv-9001
```

With an endpoint that implements the invoice policy and a Billing token for the owner of `inv-9001`, expect `200`, `401`, and `403`, respectively. Add a signature-failure case using a fixture with a modified payload, plus time-boundary cases for expiration and not-before. A controller test that inserts an authenticated principal is useful for the invoice policy but cannot show that a wrong-audience token gets rejected on the way in.

Choose signed JWTs when local verification is valuable and the API can tolerate claim decisions remaining valid for a bounded window. Choose a credential checked against the issuer or another current source of truth when rapid withdrawal or frequently changing entitlements matter more than avoiding lookups. In either case, the design test is the same: know what the credential proves, know what it does not prove, and make the API test each decision at the boundary that owns it.

**Key points**
- Use a validly signed wrong-audience token to prove the recipient check works.
- Test real bearer authentication separately from authorization with an injected identity.
- Keep `401`, `403`, and the invoice-level access decision distinct.
- Choose token lifetimes and validation architecture to match how quickly access must change.
