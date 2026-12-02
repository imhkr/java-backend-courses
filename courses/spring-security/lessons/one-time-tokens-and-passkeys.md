# One-Time Tokens and Passkeys

Nora orders supplies for a clinic. She visits the purchasing portal a few times a month, usually from a shared reception desk. She forgets her password often enough that resetting it has become part of signing in. The portal makes her prove she can read an email, then asks her to invent another password.

The portal team replaces that detour with a one-time token: a secret that expires and can be redeemed at most once. Nora asks for a link, receives it at her verified work address, and confirms sign-in. The password is gone from this path, but anyone who gets the link before she uses it can try to redeem it.

On Nora's own laptop, the portal offers a passkey instead. A passkey is a public-key credential: her authenticator holds the private key, and the portal stores the matching public key. Her fingerprint can unlock the authenticator locally; the portal does not receive her fingerprint or her private key.

Both paths lead to the same signed-in portal. The difference is what the server can verify: possession of a delivered secret in one case, and a signature tied to the portal in the other. That difference matters when someone forwards a link, visits a lookalike site, or needs to replace a laptop.

**One-time token and passkey authentication are two ways to sign in without a password: one redeems a short-lived secret, and the other verifies a signature from a registered credential bound to the site.**

## Choose the Proof First

Authentication answers “Who is making this request?” An authenticator is the device or software that holds and uses a credential, such as a laptop's credential manager or a hardware security key. Before you choose how to authenticate Nora, decide which proof you are prepared to trust.

```mermaid
flowchart TD
    Start["Sign-in request"] --> Token["Delivered secret"]
    Start --> Passkey["Registered passkey"]
    Token --> Redeem["Redeem once before expiry"]
    Passkey --> Verify["Verify a site-bound signature"]
    Redeem --> Session["Signed-in session"]
    Verify --> Session
```

1. **Sign-in request** starts with a browser that has not proved who is using it. The two arrows show alternative paths, not two steps the browser must complete.
2. **Delivered secret** goes to a channel the portal trusts for this account, such as Nora's verified mailbox. The secret works as a bearer credential: whoever holds it can present it.
3. **Redeem once before expiry** checks that the secret is still valid and claims it so another request cannot use it. Successful redemption leads to **Signed-in session**.
4. **Registered passkey** means the portal already has a public key associated with an account. The authenticator can use the corresponding private key without sending it to the portal.
5. **Verify a site-bound signature** checks the response against that public key, the portal's site identity, and a fresh challenge. Success leads to the same **Signed-in session**.
6. **Signed-in session** is the server-side record that lets subsequent browser requests reuse the authenticated identity. The session does not keep proving possession of the link or passkey on every request.

A delivered token is useful for occasional sign-in or onboarding because it needs no credential enrollment. It also inherits the delivery channel's failures. If a mailbox is compromised, a login link does not put an independent barrier in the attacker's way. A slow mail queue can make even a correctly issued link arrive too late.

Passkeys use WebAuthn, the browser standard that connects a website to an authenticator. The **relying party**, or RP, is the service that asks the browser for proof. An **origin** is a scheme, host, and port, such as `https://portal.example.com` on the default HTTPS port. An **RP ID** is a domain identifier, such as `portal.example.com`, that scopes the credential. It has no scheme or port. Related origins may use the same RP ID subject to WebAuthn rules, but the server still checks the actual origin against its allowlist.

A **challenge** is a fresh, unpredictable value supplied by the server. By checking that the response covers the expected challenge, the server distinguishes a response to this ceremony from an old recording. A **ceremony** is the exchange that starts with server options, continues through the browser and authenticator, and ends with server verification. Registration creates the credential; authentication proves possession of it later.

For Nora's portal, email links are a reasonable way to get started. For changing a payout account, treat the two proofs differently: if that action requires a recent passkey verification, do not let a recently redeemed email link satisfy the rule. Decide this before you add fallback; otherwise your fallback can undo the stronger policy.

**Key points**
- A one-time token proves possession of a secret, not who opened the mailbox.
- A passkey proves possession of a registered private key scoped to an RP ID.
- A shared session mechanism does not make two authentication methods equally trustworthy.

## Build the Two Sign-In Paths

Use Spring Boot's `spring-boot-starter-webmvc` and `spring-boot-starter-security` starters. Add `org.springframework.security:spring-security-webauthn`, managed with the same Spring Security version as the rest of the application. The example is a servlet application: requests enter through a servlet filter chain, and a successful sign-in is normally carried forward by an HTTP session.

```mermaid
flowchart TD
    Browser["Portal browser"] --> Issue["POST token request"]
    Issue --> Mail["Verified mailbox"]
    Mail --> Confirm["Open link and confirm"]
    Confirm --> Portal["Portal session"]
    Browser --> SignIn["Use registered passkey"]
    SignIn --> Portal
    Portal --> Enroll["Register another passkey"]
```

1. **Portal browser** can start with **POST token request** when Nora does not yet have a credential, or choose **Use registered passkey** when she does.
2. **POST token request** asks the application to issue a secret. The application sends it to **Verified mailbox** if the account is eligible; the browser does not receive the secret in the request response.
3. **Verified mailbox** contains the link that takes Nora to **Open link and confirm**.
4. **Open link and confirm** uses a page visit to show the confirmation form and a separate submit to redeem the secret. Success establishes **Portal session**.
5. **Use registered passkey** starts a WebAuthn authentication ceremony. A verified assertion also establishes **Portal session**.
6. **Portal session** lets Nora reach **Register another passkey**. Registration changes what can authenticate as her later, so treat it as an account security operation.

Here is the filter-chain configuration for local development. A **filter chain** is the ordered set of security filters that can process a servlet request before it reaches a controller. Use `http://localhost:8080` consistently for the local browser, the configured origin, and the links you generate. Browsers treat `localhost` as trustworthy for secure-context features such as WebAuthn. Do not switch between `localhost` and `127.0.0.1` mid-ceremony.

```yaml
# application.yml
server:
  port: 8080

portal:
  base-url: "http://localhost:8080"
  webauthn:
    rp-id: "localhost"
    origin: "http://localhost:8080"
```

```java
package com.example.portal;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.ott.OneTimeTokenGenerationSuccessHandler;

@Configuration(proxyBeanMethods = false)
public class PortalSecurity {

    private final String rpId;
    private final String origin;
    private final OneTimeTokenGenerationSuccessHandler tokenDelivery;

    public PortalSecurity(
            @Value("${portal.webauthn.rp-id}") String rpId,
            @Value("${portal.webauthn.origin}") String origin,
            OneTimeTokenGenerationSuccessHandler tokenDelivery) {
        this.rpId = rpId;
        this.origin = origin;
        this.tokenDelivery = tokenDelivery;
    }

    @Bean
    SecurityFilterChain portalFilterChain(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(requests -> requests
                .anyRequest().authenticated());
        http.oneTimeTokenLogin(tokens -> tokens
                .tokenGenerationSuccessHandler(tokenDelivery));
        http.webAuthn(passkeys -> passkeys
                .rpName("Clinic Purchasing")
                .rpId(rpId)
                .allowedOrigins(origin)); // Match the browser's public origin.
        return http.build();
    }
}
```

The one-time token configuration installs generation and redemption support. Spring Security needs a generation success handler because it cannot know how your application finds an account's verified address or sends it a message. The default generated pages are useful for learning the protocol. The token request posts to `/ott/generate`; the token sign-in page is at `/login/ott`. A custom user interface must preserve the distinction between requesting a token and submitting one.

An application looks up Nora using the username on the generated token. It does not let the browser choose the delivery address. The following contracts make that boundary explicit. Supply implementations backed by your account directory and mail queue. A `UserDetailsService` that resolves the same username supplies the account and its authorities at token redemption. An authority is a named permission or role Spring Security can use for access decisions.

```java
package com.example.portal;

import java.util.Optional;

public interface PortalAccounts {
    Optional<String> verifiedSignInAddress(String username);
}
```

```java
package com.example.portal;

import java.net.URI;

public interface SignInMail {
    void enqueue(String verifiedAddress, URI signInLink);
}
```

```java
package com.example.portal;

import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.security.authentication.ott.OneTimeToken;
import org.springframework.security.web.authentication.ott.OneTimeTokenGenerationSuccessHandler;
import org.springframework.stereotype.Component;
import org.springframework.web.util.UriComponentsBuilder;

@Component
public final class PortalTokenDelivery
        implements OneTimeTokenGenerationSuccessHandler {

    private final PortalAccounts accounts;
    private final SignInMail mail;
    private final URI baseUrl;

    public PortalTokenDelivery(
            PortalAccounts accounts,
            SignInMail mail,
            @Value("${portal.base-url}") URI baseUrl) {
        this.accounts = accounts;
        this.mail = mail;
        this.baseUrl = baseUrl;
    }

    @Override
    public void handle(
            HttpServletRequest request,
            HttpServletResponse response,
            OneTimeToken token) throws IOException {
        accounts.verifiedSignInAddress(token.getUsername()).ifPresent(address -> {
            URI link = UriComponentsBuilder.fromUri(baseUrl)
                    .path("/login/ott") // Use the configured public host.
                    .queryParam("token", "{tokenValue}")
                    .encode(StandardCharsets.UTF_8)
                    .buildAndExpand(token.getTokenValue())
                    .toUri();
            mail.enqueue(address, link);
        });
        response.setStatus(HttpServletResponse.SC_ACCEPTED);
        response.setContentType("text/plain;charset=UTF-8");
        response.getWriter().write(
                "If the account can sign in this way, check its mailbox.");
    }
}
```

Return the same outward response for unknown and ineligible accounts. The handler illustrates the response shape, not a guarantee that the endpoint hides account existence: timing, queue failures, and rate-limit responses can still leak which branch ran. A production design can queue a request for asynchronous account lookup and delivery, with a common response for both outcomes. The queue then handles credential material and needs restricted access and short retention.

WebAuthn registration is different from token delivery. Once Nora signs in, she can enroll a passkey under her existing identity. Keep registration behind authentication; never take an arbitrary username from the registration page and attach a credential to it. Use the built-in browser flow to learn the exchange before replacing it with a custom page. Persist credential relationships before offering the feature to real users; an enrollment that disappears on restart is not a viable sign-in method.

**Key points**
- Configure both sign-in paths in the chain that handles the portal.
- Derive delivery addresses from verified account data and link origins from trusted configuration.
- Protect enrollment because it grants a new way to sign in as an existing account.

## Under the Hood

`HttpSecurity.build()` assembles a `SecurityFilterChain` at startup. In a Boot servlet application, a `DelegatingFilterProxy` connects servlet requests to Spring Security's `FilterChainProxy`. The latter picks the first matching chain. The one-time-token and WebAuthn configurers contribute filters to that chain, so the browser can use their endpoints without application controllers for each exchange.

This setup is not repeated for each request. The chain, filters, and service references are built during startup. The challenge, raw token, request authentication, and security context are runtime data. The servlet container supplies a worker for each request; the worker that generates a token does not wait for Nora to open her email, and the worker that returns WebAuthn options does not wait for her to touch a security key.

### Follow the Token

`GenerateOneTimeTokenFilter` processes the generation request and asks a `OneTimeTokenService` to generate a token. The service records enough state to check expiry and enforce single use. After generation, the filter hands the `OneTimeToken` to `OneTimeTokenGenerationSuccessHandler`. In this application that handler finds the address and queues the link. Issuing a token does not authenticate the browser that requested it.

The link leads to a form containing the token value. The form submits the value in a separate request; merely opening the link is not redemption. The flow below starts after generation, when Nora already has a link.

```mermaid
sequenceDiagram
    participant B as Browser
    participant F as Token filter
    participant M as Manager
    participant P as Token provider
    participant S as Token store
    B->>F: POST token value
    F->>M: Authenticate token
    M->>P: Select token provider
    P->>S: Consume valid token
    S-->>P: Return token and username
    P->>P: Load current account
    P-->>M: Return authenticated identity
    M-->>F: Return authenticated identity
    F-->>B: Save context and redirect
```

1. **Browser** submits the token to **Token filter**, the `OneTimeTokenAuthenticationFilter`. The filter packages the submitted value in a `OneTimeTokenAuthenticationToken` that is not yet authenticated.
2. **Token filter** calls **Manager**, an `AuthenticationManager`. The filter handles the HTTP exchange; it leaves interpretation of the credential to the authentication machinery.
3. **Manager**, normally a `ProviderManager`, selects **Token provider**, the `OneTimeTokenAuthenticationProvider`, because it supports the incoming authentication type.
4. **Token provider** asks **Token store**, represented by `OneTimeTokenService`, to consume the token. “Consume” means claim it for this attempt, not just look it up.
5. **Token store** returns the stored token and username on the success path. An expired, missing, or already claimed token cannot advance to that path.
6. **Token provider** loads the current account through `UserDetailsService` and constructs an authenticated result with its authorities. The account lookup uses the username associated with the stored token, not a username supplied alongside the token in the redeeming request.
7. **Token provider** returns the authenticated identity to **Manager**, which returns it to **Token filter**. If account resolution or another required check fails after consumption, do not assume the token can be reused.
8. **Token filter** completes the normal authentication success path: it places the identity in a `SecurityContext`, uses the configured repository to save it, and invokes the success handler. With the normal session-backed browser setup, **Browser** follows the redirect with a session cookie rather than reposting the token.

The context is the holder for the authenticated identity on a request. A session-backed repository lets later requests recover it; the worker's thread-local security context is not what persists across requests. On login, the session authentication strategy can also change the session ID to keep a pre-login ID from carrying through unchanged.

### Follow the Passkey

During registration, `PublicKeyCredentialCreationOptionsFilter` serves registration options for the signed-in user, including a challenge and RP information. `WebAuthnRegistrationFilter` handles the browser's subsequent registration submission. The browser passes those options to `navigator.credentials.create`. The authenticator creates a key pair for the RP and returns a registration response. The server checks it against the ceremony it started and associates the credential ID and public key with the account. A credential ID is a lookup identifier, not a secret or an account password.

Authentication has its own challenge and options. In a session-backed flow, keep those options associated with the initiating browser session across the options request and the response submission. Do not confuse this short-lived ceremony state with the credential repository, which must retain the user's public key and account relationship across sessions and restarts.

```mermaid
sequenceDiagram
    participant B as Browser
    participant W as WebAuthn
    participant A as Authenticator
    participant R as Credential repo
    B->>W: Request sign-in options
    W-->>B: Return challenge and RP ID
    B->>A: Request credential assertion
    A-->>B: Return signed assertion
    B->>W: Submit assertion
    W->>R: Find credential by ID
    R-->>W: Return key and account link
    W->>W: Verify response and policy
    W-->>B: Establish signed-in session
```

1. **Browser** asks **WebAuthn**, the application's WebAuthn filter and verification layer, for sign-in options.
2. **WebAuthn** returns a fresh challenge and the RP ID to **Browser** and retains the expected options for verification. The options request does not yet authenticate anyone.
3. **Browser** calls `navigator.credentials.get`, asking **Authenticator** for an assertion, the response that proves use of the credential. The browser checks whether the requested RP ID is allowed for the calling origin.
4. **Authenticator** selects a credential for the RP and returns the signed assertion to **Browser**. Local user verification, such as a PIN or biometric check, depends on the ceremony requirements and the authenticator. The PIN or biometric is not part of the response sent to the portal.
5. **Browser** submits the assertion to **WebAuthn**. Spring Security's `WebAuthnAuthenticationFilter` handles the authentication submission.
6. **WebAuthn** uses the credential ID to look up the record in **Credential repo**, represented by a `UserCredentialRepository`. It uses the stored account relationship instead of treating an arbitrary client-supplied username as proof.
7. **Credential repo** supplies the stored public key and credential data that link it to the account. The portal needs no copy of the private key.
8. **WebAuthn** verifies the expected challenge, the origin, the RP ID hash, the signature, and the required authenticator flags. The signature covers authenticator data and a hash of the browser's client data. Those pieces bind the assertion to the RP and the ceremony rather than to a reusable password.
9. **WebAuthn** establishes **Browser**'s signed-in session only after verification succeeds. The portal can then authorize requests using the authenticated identity.

The RP ID and origin checks are why a lookalike site on a different domain cannot simply ask the browser for Nora's portal passkey. They do not protect an application whose trusted origin is itself compromised. Nor does a successful assertion sign each action in the session: ordinary authenticated requests after login still rely on the session cookie.

### See It Yourself

For token sign-in, put breakpoints in `PortalTokenDelivery.handle` and `OneTimeTokenAuthenticationProvider.authenticate`. Request a link, open it, and then submit the form. The delivery breakpoint fires only for the generation request, and the provider breakpoint fires only on submission. Do not set a plain breakpoint in `GenerateOneTimeTokenFilter.doFilterInternal`. That filter checks its request matcher inside the method, so the breakpoint stops on every request that passes through the chain. Submit the same token again from a fresh browser session to watch the consumed-token failure path. Use a local account and keep the token out of logs and screenshots.

For passkeys, open the browser's Network panel during registration and the next sign-in. Find the options response, then find the submission sent after you interact with the authenticator. Compare the server challenge with the challenge in the submitted client data, accounting for its encoding. The gap between requests is time spent in the browser and authenticator, not a blocked servlet worker. At the `WebAuthnAuthenticationFilter.attemptAuthentication` breakpoint, inspect which request carries the assertion and confirm that it carries no private key.

**Key points**
- Spring Security builds the filters at startup and processes credentials on separate runtime requests.
- Token generation sends a credential; token redemption is what authenticates.
- WebAuthn uses the stored public key to verify the assertion's signature and checks that the assertion is bound to the expected challenge and site.
- A successful login saves identity for later requests; a worker thread does not hold it between requests.

## Make It Survive Production

A single process can store tokens in memory and make a convincing demo. With two replicas, a token can be created on one and redeemed on the other. Even when both use the same database, two simultaneous requests can present the same token. Correctness requires the shared store to decide which request gets it, without a gap between checking the row and claiming it.

```mermaid
flowchart TD
    First["First redemption"] --> Claim["Atomic database claim"]
    Second["Second redemption"] --> Claim
    Claim -->|row returned| Commit["Commit claim"]
    Claim -->|no row returned| Denied["Denied request"]
    Commit -->|committed| Winner["Winning request"]
    Commit -->|not committed| Denied
    Winner --> Account["Check current account"]
    Account -->|eligible| Session["Sign-in succeeds"]
    Account -->|ineligible| Denied
```

1. **First redemption** and **Second redemption** present the same secret. Either request may reach the database first.
2. **Atomic database claim** checks and consumes in one operation. “Atomic” here means there is no intermediate state in which two requests can both claim success for one row.
3. The **row returned** branch gives the caller the username, but it becomes the **Winning request** only after **Commit claim** succeeds. No returned row or no committed claim leads to **Denied request**; an expired or unknown token can receive the same outward denial.
4. **Winning request** moves to **Check current account**. A token issued yesterday must not revive an account disabled since then, even if its expiry time has not passed.
5. The **eligible** branch reaches **Sign-in succeeds**. The **ineligible** branch reaches **Denied request** and does not make the token valid again.
6. **Sign-in succeeds** issues the authenticated session. **Denied request** issues no new session and avoids telling the caller which token check failed.

The following SQL is a storage design for a custom `OneTimeTokenService`, not the schema for Spring Security's JDBC implementation. The application generates a high-entropy secret with a cryptographically secure random generator and stores a SHA-256 digest, a fixed-size fingerprint of that secret. A stolen database row then does not directly supply the link. The same claim does not hold for a short numeric code: its small search space makes guessing the original from a digest practical.

```sql
CREATE TABLE portal_login_token (
    token_digest bytea PRIMARY KEY,
    username text NOT NULL,
    expires_at timestamptz NOT NULL
);

CREATE INDEX portal_login_token_expiry
    ON portal_login_token (expires_at);
```

In the next snippets, `$1` is the bound digest of the presented value. The wrong implementation treats the first query as proof of ownership. Both requests can read the same valid row before either deletes it. If your application signs both in based on that read, a later delete does not repair the race.

```sql
-- Wrong: both callers can accept the result of this read.
SELECT username
FROM portal_login_token
WHERE token_digest = $1 AND expires_at > statement_timestamp();

DELETE FROM portal_login_token WHERE token_digest = $1;
```

Use a single write with a returned result. Only the caller that receives a row and commits the claim may advance to authentication success. Under PostgreSQL's default `READ COMMITTED` isolation, a concurrent delete waits for the first transaction to resolve; if the first commits the deletion, the other cannot delete and return that row. Keep this transaction short and finish it before issuing the session.

```sql
-- Right: only a successful claim returns the account name.
DELETE FROM portal_login_token
WHERE token_digest = $1 AND expires_at > statement_timestamp()
RETURNING username;
```

**Keep email out of the critical request path.** A synchronous mail call holds a servlet worker while the provider responds. Under provider throttling, blocked workers can slow the whole portal. Queue delivery with bounded capacity, measure queue age against the token lifetime, and stop sending messages whose tokens are already stale. Throttle requests by account as well as by source so one caller cannot flood a mailbox.

**Treat the link as a secret all the way to redemption.** Query strings can reach reverse-proxy access logs, analytics, and browser history. Omit the token query parameter from logs, avoid third-party resources on the confirmation page, and send `Referrer-Policy: no-referrer` from that page. Keep `GET` non-consuming: mail scanners often follow links, and a page preview must not spend someone's sign-in attempt. Keep cross-site request forgery protection on for browser form submissions; it checks that another site did not silently cause the browser to submit the form in the portal's session.

**Separate durable credentials from temporary ceremony state.** Every serving replica needs access to Nora's registered public key. The replica that verifies her assertion also needs the expected options from the earlier request. If those options live in the HTTP session, use a session topology that preserves that state across both requests. A rollout that preserves credentials but drops all pending sessions can interrupt active ceremonies without deleting anyone's passkeys. A rollout that drops the credential repository breaks future sign-ins too.

**Use the browser-visible host.** In production, configure HTTPS, the external base URL, and exact allowed origins. An internal load-balancer host is not the browser origin. Changing the RP ID can make existing credentials unusable on the new domain. Treat that change as a credential migration that needs an enrollment path while users can still prove their identity.

**Key points**
- Claim one-time tokens atomically in a shared store before establishing a session.
- Preserve passkey credentials across deployments and ceremony state across the requests that need it.
- Keep secrets out of telemetry and measure delay as well as delivery failures.
- Treat RP ID changes as credential migrations, not cosmetic URL changes.

## What One-Time Tokens and Passkeys Are NOT

```mermaid
flowchart TD
    Choice["Passwordless sign-in"] --> Token["Delivered token"]
    Choice --> Passkey["Passkey assertion"]
    Token --> Session["Browser session"]
    Passkey --> Session
    Recovery["Account recovery"] --> Enrollment["Replacement enrollment"]
    Enrollment -->|registers credential| Passkey
```

1. **Passwordless sign-in** describes how the user authenticates, not how subsequent requests carry identity. It can start with **Delivered token** or **Passkey assertion**.
2. **Delivered token** is consumed once to establish **Browser session**. It does not become the session credential.
3. **Passkey assertion** is verified for a fresh ceremony and can also establish **Browser session**. The authenticator does not have to sign each page request.
4. **Account recovery** restores access when ordinary sign-in methods are unavailable. It is a separate policy decision rather than a property of either sign-in mechanism.
5. **Replacement enrollment** lets the recovered user register a credential. The arrow to **Passkey assertion** means that this credential can produce assertions in later sign-ins, which is why enrollment must be protected as carefully as recovery.

### Not a Second Factor by Default

A factor is a category of evidence, such as something you know or something you possess. If the portal accepts an email link by itself, that link is the sign-in method, not a second factor added to a password. A passkey ceremony can also verify the local user through an authenticator PIN or biometric. If your policy requires that verification, require and check the user-verification result; do not infer it from the word “passkey” or from a browser prompt.

### Not Proof for Every Request

The token is gone after redemption and the challenge is scoped to one ceremony. The session persists. Anyone who obtains a usable session cookie can act through that session without presenting either original proof again. Set appropriate session lifetimes and cookie protections. For sensitive changes, require a fresh ceremony and record the time and type of proof your application actually verified.

### Not an Account Recovery Policy

A new laptop is not always a lost credential: some passkeys sync through a credential provider, while others stay on a specific device or security key. Offer a way to enroll more than one credential and revoke a lost one. If gaining access to an email account is enough to enroll a replacement passkey, email remains a path to account takeover. For high-risk accounts, use a recovery procedure that matches the assurance you expect at sign-in.

**Key points**
- Passwordless describes a sign-in path, not a factor count.
- The session needs its own protections even when sign-in resists phishing.
- Recovery and replacement enrollment determine what happens when the primary credential is lost.

## Putting It All Together

Start with the account already in your system, not with the login button. Nora needs a verified mailbox to receive a link, a stable account identity to own a passkey, and an explicit policy for replacing either. Decide which actions accept an email-authenticated session before you add a passkey button to the login page.

```mermaid
flowchart TD
    Account["Existing account"] --> Link["First sign-in by link"]
    Link --> Enroll["Enroll passkey"]
    Enroll --> Return["Return with passkey"]
    Return --> Sensitive["Sensitive account change"]
    Sensitive -->|fresh proof required| Verify["Verify a fresh assertion"]
    Verify --> Apply["Apply authorized change"]
```

1. **Existing account** carries a stable account identity and a verified delivery address. That identity, not the address text in a login request, owns any new credential.
2. **First sign-in by link** consumes one secret and establishes a session at the assurance the portal assigns to email sign-in.
3. **Enroll passkey** binds a new public key to that account in an authenticated ceremony. For accounts that already have a passkey, consider requiring a fresh passkey assertion before adding another.
4. **Return with passkey** tests a new session rather than relying on the session that enrolled the credential. Nora can sign back in without mail.
5. **Sensitive account change** is a separate operation, such as routing future payments to a new account. The **fresh proof required** branch reflects a policy stricter than ordinary session access.
6. **Verify a fresh assertion** runs a new ceremony and checks that the result belongs to the signed-in account. It does not accept a stale assertion or silently substitute email for the required proof.
7. **Apply authorized change** happens only after both the fresh authentication check and the application's permission check pass. A valid passkey identifies Nora; it does not grant permission to change every supplier's records.

Before release, test the boundaries as well as the successful path. Redeem the same token from two clients and check that exactly one gets a session. Generate on one replica and redeem on another. Confirm that opening the link without submitting it leaves it usable. Enroll a passkey, restart the application, and use it from a new session. Check that an assertion from an unexpected origin or an old challenge does not establish a session.

Give support staff a clear way to distinguish failures without showing them credentials. Record the authentication method, a request correlation ID, and a coarse outcome such as expired token or rejected assertion. Watch for mail delays, drops in ceremony completion, and failures after changes to DNS, proxies, or session routing. A user report of “I can't sign in” can be a delivery problem, a missing challenge, or a credential scoped to the old host; those should not all look the same to an operator.

**Key points**
- Use delivered tokens where mailbox access is an acceptable proof.
- Prefer passkeys when you need a sign-in proof bound to your site.
- Test replay, concurrent redemption, replica changes, and credential persistence before rollout.
- Keep authentication method, freshness, and permission distinct for sensitive actions.
