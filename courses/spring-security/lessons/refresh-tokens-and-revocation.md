# Refresh Tokens and Revocation

A warehouse supervisor signs in to the dispatch dashboard at 08:00. The dashboard calls the dispatch API with an *access token*: a credential that lets the API accept requests on the supervisor’s behalf. At 08:05 the token expires, but the supervisor still has orders to approve.

If the dashboard only had that access token, it would have to send the supervisor back to sign in. Instead, it sends a *refresh token*, a separate credential, to the authorization server. That server issues access tokens; the dispatch API accepts them. The refresh token never needs to reach the dispatch API.

Now suppose someone copies the refresh token from a diagnostic log. If the authorization server accepts the same token repeatedly, clearing the dashboard’s cookies does nothing to stop the copy from working. With *rotation*, each successful refresh replaces the credential that was just used. If that spent credential shows up again, the server can act on the reuse.

At 08:17 the supervisor reports the incident. Operations needs two answers: “Can this sign-in still mint tokens?” and “Will the dispatch API still accept a token that was already issued?” Those are separate questions, and a safe design gives each one a deadline.

**Refresh-token rotation replaces a refresh credential after use, while revocation withdraws permission to use a credential or continue the authorization it represents.**

## Separate Renewal From API Access

Think of a *grant* as permission recorded by the authorization server for a client to act on behalf of a user. A *client* is the application requesting tokens, such as the dashboard’s server. A *token family* is the chain of refresh credentials descended from one initial credential. In this design, one family represents one device sign-in; revoking the supervisor’s tablet does not automatically revoke the supervisor’s laptop.

Make the access token short-lived: five minutes in this example. Make the family last at most eight hours from sign-in. These are example policy choices. They bound different things: five minutes limits ordinary API use of an already issued token after renewal stops; eight hours limits how long the dashboard can renew without a fresh sign-in. Rotation does not move the eight-hour deadline.

```mermaid
flowchart LR
    D["Dashboard server"] -->|"Access token"| P["Dispatch API"]
    D -->|"Refresh token"| A["Authorization server"]
    A -->|"New access and refresh tokens"| D
    O["Operations console"] -->|"Revoke family"| A
```
1. The Dashboard server sends an access token to the Dispatch API. The API checks whether it can accept that request; it does not renew the token.
2. The Dashboard server sends the refresh token to the Authorization server. That server checks the client and the state of the credential before deciding whether to renew.
3. The Authorization server returns a new access token and a replacement refresh token. The Dashboard server saves the replacement for the next renewal.
4. The Operations console asks the Authorization server to revoke the family. That stops future renewal; it is not a message to the Dispatch API about tokens already in circulation.

Use the OAuth 2.0 token endpoint for renewal. Here the Dashboard server is a *confidential client*: it can keep a client secret off the browser. HTTP Basic authenticates the client in this example, while the form body supplies the refresh grant type and the user’s refresh credential. Neither credential belongs in a URL, application log, or shell trace.

```bash
curl --silent --show-error --fail-with-body \
  --user "$DASHBOARD_CLIENT_ID" \
  --data-urlencode 'grant_type=refresh_token' \
  --data-urlencode "refresh_token=$REFRESH_TOKEN" \
  "$ISSUER/oauth2/token"
```

This is an interactive diagnostic command: `curl` prompts for the client password. Use disposable credentials on a trusted machine; expanded command arguments can be visible to local processes. The response contains live tokens, so do not run it in a build log or paste the response into a ticket. A deployed client should send credentials from memory over TLS and replace the stored refresh token before releasing the lock it uses to coordinate renewal.

At the token endpoint, `invalid_grant` tells the client it cannot use the submitted grant. An expired, revoked, or replayed refresh token can produce that same error. Do not retry it in a loop or tell the user that theft was proven. Discard the unusable credential and start a fresh authorization flow when the user needs to continue.

**Key points**
- Send access tokens to APIs and refresh tokens only to the authorization server.
- A family models a sign-in you can revoke without necessarily signing out every device.
- The access-token lifetime and the family deadline bound different risks.

## Configure Rotation and Make Reuse a Policy

Spring Security’s authorization server associates token settings with each `RegisteredClient`, its record of an OAuth client. Set `reuseRefreshTokens(false)` to request rotation. Set `refreshTokenTimeToLive` separately: it controls the lifetime used to issue a refresh token, not the absolute lifetime of a chain of replacements.

```java
package com.example.dispatchsecurity;

import java.time.Duration;
import org.springframework.security.oauth2.server.authorization.settings.TokenSettings;

public final class DispatchTokenPolicy {

    private DispatchTokenPolicy() {
    }

    public static TokenSettings rotatingTokens() {
        return TokenSettings.builder()
                .accessTokenTimeToLive(Duration.ofMinutes(5))
                .refreshTokenTimeToLive(Duration.ofHours(8))
                .reuseRefreshTokens(false) // Replace the submitted token on success.
                .build();
    }
}
```

Pass `DispatchTokenPolicy.rotatingTokens()` to the `RegisteredClient` builder’s `tokenSettings(...)` method. The client must also be registered for the refresh-token grant. This snippet configures issuance; it does not install replay detection. In particular, replacing a stored refresh token is not the same as remembering that the old token belonged to a family. If the server cannot look up a spent credential, it cannot use that credential to identify and revoke its successor.

For the stronger policy, store a family row and a row per refresh credential. A refresh token in this design is *opaque*: a random value that carries no information the client needs to interpret. Generate it with a cryptographically secure random generator. Store its SHA-256 digest, a fixed-size fingerprint, in the family ledger rather than storing the raw credential there. This assumes tokens have high entropy; hashing a user-chosen password with plain SHA-256 would not be an equivalent design. The ledger also records which family owns the digest, when the token expires, and whether it was spent.

```mermaid
flowchart TD
    R["Refresh request from authenticated client"] --> D["Look up digest"]
    D -->|"No match"| N["Return invalid_grant"]
    D -->|"Family found"| L["Lock family"]
    L --> C["Check client and token state"]
    C -->|"Active token"| S["Spend token and insert successor"]
    C -->|"Spent token in active family"| V["Revoke family"]
    C -->|"Other invalid request"| N["Return invalid_grant"]
    S --> T["Commit and return tokens"]
    V --> E["Commit and return invalid_grant"]
```
1. A Refresh request presents a credential. Look up its digest to find the candidate family.
2. Lock family takes the database row lock that serializes refresh and revocation for that family.
3. Check client and token state verifies the authenticated client, the family deadline and revocation status, and the submitted token’s state. Read mutable state after taking the lock.
4. For an Active token, Spend token and insert successor marks the submitted digest as spent and saves a new active digest in the same transaction.
5. For a Spent token in active family, Revoke family makes all refresh credentials in that family unusable. Under this policy, even a legitimate duplicate can trigger revocation.
6. Other invalid requests take the Return invalid_grant path after client authentication. For example, a wrong-client submission must not revoke somebody else’s family.
7. Commit and return tokens exposes the new credentials only after the successful state change is durable.
8. Commit and return invalid_grant makes replay-triggered revocation durable before the client receives the error.

A PostgreSQL ledger can enforce the invariant that a family has at most one unspent credential:

```sql
CREATE TABLE refresh_family (
    id uuid PRIMARY KEY,
    client_id text NOT NULL,
    absolute_expires_at timestamptz NOT NULL,
    revoked_at timestamptz
);

CREATE TABLE refresh_credential (
    digest bytea PRIMARY KEY CHECK (octet_length(digest) = 32),
    family_id uuid NOT NULL REFERENCES refresh_family (id),
    expires_at timestamptz NOT NULL,
    spent_at timestamptz
);

CREATE UNIQUE INDEX refresh_one_unspent_per_family
    ON refresh_credential (family_id)
    WHERE spent_at IS NULL; -- Backstop the invariant in the database.
```

This schema is an application-owned example, not the schema for `JdbcOAuth2AuthorizationService`. Keep spent rows at least while their family can still renew if you want to detect replay throughout that period. Deleting a spent digest early turns a replay into an unknown token: you can reject it but can no longer identify the family to revoke.

The tempting implementation validates first and writes later. A plain read does not reserve the right to rotate: two requests can both read `spent_at IS NULL` before either writes.

```sql
SELECT family_id, spent_at
FROM refresh_credential
WHERE digest = decode(:token_digest_hex, 'hex'); -- Wrong: this read reserves nothing.
```

Instead, use one transaction for the family lock, the authoritative reads, and the state change. These named parameters are for Spring’s `NamedParameterJdbcTemplate`. The initial digest lookup is only a way to find `family_id`; the family ID on a credential is immutable.

```sql
SELECT client_id, absolute_expires_at, revoked_at
FROM refresh_family
WHERE id = :family_id
FOR UPDATE; -- Refresh and revocation take this same lock.

SELECT family_id, expires_at, spent_at
FROM refresh_credential
WHERE digest = decode(:token_digest_hex, 'hex')
  AND family_id = :family_id;

UPDATE refresh_credential
SET spent_at = :decision_time
WHERE digest = decode(:token_digest_hex, 'hex')
  AND family_id = :family_id
  AND spent_at IS NULL;

INSERT INTO refresh_credential (digest, family_id, expires_at)
VALUES (decode(:successor_digest_hex, 'hex'), :family_id, :successor_expiry);
```

The `UPDATE` and `INSERT` are the active-token branch only. Require the update to affect one row before inserting; cap `:successor_expiry` at the family deadline. Take `:decision_time` after acquiring the lock so a request that waited past expiry cannot use an earlier timestamp. On the replay branch, set `refresh_family.revoked_at` instead. Return a rejection outcome from the transaction, then translate it to `invalid_grant` outside it. Throwing an unchecked OAuth exception from inside a Spring transaction normally rolls the transaction back, including the revocation you just wrote.

**Key points**
- `reuseRefreshTokens(false)` requests replacement, not a family-wide replay policy.
- Keep spent-token history if a replay must identify the active family.
- Serialize refresh and revocation on the same family row; commit before answering.

## Under the Hood

At startup, Spring Security builds the authorization server’s `SecurityFilterChain`, the ordered filters that handle its HTTP endpoints. It wires an `OAuth2TokenEndpointFilter` and an authentication manager with providers for supported token grants. An `AuthenticationProvider` is the component that handles one kind of authentication request. The refresh provider is `OAuth2RefreshTokenAuthenticationProvider`; `OAuth2AuthorizationService` is the interface used to load and save authorization records. An `OAuth2Authorization` record holds the grant and its token state. None of these startup objects creates a per-user request thread or precomputes future tokens.

At run time, the servlet container dispatches the incoming request to a request thread. For the confidential client in this lesson, `OAuth2ClientAuthenticationFilter` processes the client’s Basic credentials before the token endpoint handles the grant. A known client ID alone is not proof of client identity. Only after client authentication can the refresh provider check that the submitted credential belongs to that client.

The next diagram shows the standard successful refresh path, before adding the custom family ledger.

```mermaid
sequenceDiagram
    participant D as Dashboard
    participant F as Token filter
    participant P as Refresh provider
    participant S as Auth service
    participant G as Generator
    D->>F: POST refresh grant
    F->>P: Authenticate via manager
    P->>S: Look up refresh token
    S-->>P: Return authorization
    P->>G: Generate access token
    G-->>P: Return access token
    P->>G: Generate refresh token
    G-->>P: Return replacement
    P->>S: Save updated authorization
    P-->>F: Return token result
    F-->>D: Write token response
```
1. Dashboard sends one POST containing its client Basic credentials and refresh form. In this setup, `OAuth2ClientAuthenticationFilter` authenticates the client before the request continues to `OAuth2TokenEndpointFilter`.
2. Token filter uses `OAuth2RefreshTokenAuthenticationConverter` to turn the form into an `OAuth2RefreshTokenAuthenticationToken`. It submits that request to its authentication manager. `ProviderManager` selects Refresh provider because that provider supports the request type.
3. Refresh provider calls `OAuth2AuthorizationService.findByToken(...)` on Auth service with `OAuth2TokenType.REFRESH_TOKEN`. The token lookup locates the authorization record rather than trusting a family or user ID supplied by the client.
4. Auth service returns the authorization. Refresh provider checks that it belongs to the authenticated client, that the client is allowed to refresh, and that the token is active. If the request specifies a scope, the provider checks that it does not expand the originally authorized scopes. A *scope* names a permission the client is allowed to request.
5. Refresh provider asks Generator, an `OAuth2TokenGenerator`, to generate the access token. The generation context includes the client and authorization so issuance uses server-side state.
6. Generator returns the access token. If the configured format is a signed JSON Web Token, or JWT, this step produces the signed token the API will validate later.
7. With refresh-token reuse disabled, Refresh provider asks Generator for a replacement refresh token.
8. Generator returns the replacement. The client still has not received either credential.
9. Refresh provider calls `save(...)` on Auth service with the updated authorization. This is the storage step, not a guarantee that the whole read, check, and save sequence was serialized.
10. Refresh provider returns the successful authentication result through the manager to Token filter.
11. Token filter writes the token response to Dashboard. Dashboard must now store the replacement; the server cannot know whether the response reached the client.

If `JdbcOAuth2AuthorizationService` is your authorization store, those lookup and save calls are database operations. Merely switching to JDBC does not make the provider’s whole read–check–write sequence atomic. A replay policy needs a transaction boundary around the decision and state change, not just a transaction around `save(...)`. With a custom refresh provider, route refresh requests through the ledger-backed decision without falling back to the default provider for the same request. Make the ledger and any authorization records your implementation updates commit together. An isolated check in a response handler is too late: the provider has already made the issuance decision.

In the PostgreSQL design, the first request holds the family lock until commit. A second request for that family waits on its own database connection; in a servlet application that synchronous wait also ties up a request thread. At PostgreSQL’s default `READ COMMITTED` isolation level, the second request’s subsequent credential query sees the first request’s committed `spent_at`. With strict replay handling it revokes the family, even if both calls came from the same dashboard. The lock makes the outcome consistent, not necessarily pleasant for the user.

Revocation follows a similar HTTP path but makes a different decision. At the configured revocation endpoint, `/oauth2/revoke` by default, `OAuth2TokenRevocationEndpointFilter` dispatches to `OAuth2TokenRevocationAuthenticationProvider`. The standard provider locates the token through `OAuth2AuthorizationService`, checks ownership for a recognized token, and saves invalidation in the authorization record. It does not send a message to each resource server. It also does not automatically know about an application-owned family ledger: if revoking a refresh token is supposed to close its whole family, wire that behavior into the revocation path as well as the administrative sign-out path, using the same lock as refresh.

### See It Yourself

Set a breakpoint in `OAuth2RefreshTokenAuthenticationProvider.authenticate(...)` and another in `JdbcOAuth2AuthorizationService.save(...)` if you use the JDBC store. In a test environment, submit one known refresh token twice. On the first call, watch the authorization update and the response contain a replacement. On the second, inspect the lookup for the old value. With ordinary replacement and no retained history, a failed lookup is not evidence of a family revocation.

For the custom ledger, open two PostgreSQL sessions. Take the family row lock in the first, then issue the same lock query in the second. Observe that the second waits. Mark the credential spent and commit in the first session, then read the credential in the second. You should see the committed timestamp there. Keep raw tokens out of SQL logs and traces during the exercise.

**Key points**
- The filter parses the request; the provider makes the decision; the service loads and saves state.
- JDBC persistence alone does not serialize refresh decisions.
- Authorization-server invalidation does not notify a JWT-validating API.

## Choose How Fast Access Must Stop

A signed JWT normally lets the API check the signature and claims locally. *Claims* are fields such as the issuer, the intended audience, and the expiration time. In Spring Security, a resource server configured for JWTs uses a `JwtDecoder` to decode and validate the token. Once the API is operating with the required signing keys, an ordinary local validation does not ask the authorization database whether a family was revoked. That independence is what you bought by choosing locally validated JWTs.

If stopping renewal plus a short access-token lifetime is acceptable, keep local JWT validation. Be honest about the bound: a token issued just before revocation may be accepted for nearly its full lifetime, plus any expiration clock tolerance the API allows. A request that already passed authentication is not undone. This may be fine for listing dispatch jobs. It may be unacceptable for approving a large payment.

When an operation must consult current token state, one option is *introspection*, an authenticated request from the API to the authorization server to ask whether an access token is active. An opaque access token has no locally usable claims, so this is a natural fit. The following is configuration for the **Dispatch API**, not the dashboard or the authorization server:

```yaml
spring:
  security:
    oauth2:
      resourceserver:
        opaquetoken:
          introspection-uri: https://login.example.com/oauth2/introspect
          client-id: dispatch-api
          client-secret: ${DISPATCH_INTROSPECTION_SECRET}
```

Configure the API’s filter chain to use `opaqueToken(...)`, and register the API’s introspection credentials at the authorization server. Use a separate client identity from the dashboard’s. Configure access-token issuance for the dashboard with `OAuth2TokenFormat.REFERENCE` if you want opaque access tokens. For family revocation to affect introspection, the introspection response must reflect the revoked family, either by consulting that state or by checking access-token records invalidated when the family was closed. Switching YAML alone does not connect those decisions.

```mermaid
flowchart LR
    A["API receives access token"] --> C["Validation mode"]
    C -->|"Local JWT"| J["Check signature and claims"]
    C -->|"Introspection"| I["Ask authorization server"]
    J -->|"Valid"| P["Continue to authorization"]
    J -->|"Invalid"| R["Reject request"]
    I -->|"Active"| P
    I -->|"Inactive or unavailable"| R
```
1. API receives access token from the caller. Validation mode is configured by the API operator, not selected by the caller.
2. Local JWT takes the Check signature and claims path. A valid token goes to Continue to authorization, where the API still checks whether this operation is allowed. An invalid token goes to Reject request.
3. Introspection takes the Ask authorization server path. An active response goes to Continue to authorization, not straight to the protected operation.
4. An inactive response or an unavailable introspection service leads to Reject request in this fail-closed design. The service should distinguish the dependency outage from an inactive credential in its telemetry, even though neither grants access.

Introspection adds a network round trip and can make authorization-server capacity the ceiling for API traffic. Give the call a bounded timeout and load-test it at the API’s expected concurrency. If you cache an active answer, cap its lifetime by both the token expiry and the maximum revocation lag you promised. When the introspection service is unavailable, serving a cached active result can preserve availability at the cost of accepting a revoked token until the cached result’s policy deadline. Make that a deliberate policy, not an accidental fallback.

A second choice for JWTs is a *denylist*: a lookup of revoked token IDs, or of revoked families if your tokens carry a family identifier. Check it on the API paths that need it, expire entries only once affected tokens can no longer pass validation, and budget for cache propagation and store failures. This keeps JWT claim validation local but adds an online check where you use the list. Do not replace the signing key as a routine logout mechanism. It affects unrelated users and its effect depends on verifier key caches.

**Key points**
- Revoking refresh permission does not by itself stop an already-issued JWT.
- Introspection and denylists buy fresher decisions at a latency and availability cost.
- Define the revocation deadline at the API, including clock tolerance, caches, and in-flight requests.

## What Refresh-Token Revocation Is NOT

```mermaid
flowchart TD
    Q["User asks to sign out"] --> B["Clear browser session"]
    Q --> F["Close refresh family"]
    Q --> A["Apply API access policy"]
```
1. User asks to sign out is a product action, not a single storage operation. Decide which of the three effects the action must promise.
2. Clear browser session removes the dashboard’s local sign-in state. It does not reach copies of credentials outside that session.
3. Close refresh family stops the Authorization server from renewing that sign-in. A client-facing revocation endpoint must implement that family policy if you expect this effect from that endpoint.
4. Apply API access policy determines what happens to access tokens already issued. Depending on the API’s validation mode, they may remain valid until expiry or fail at the next state check.

### Not Just Deleting a Cookie

A dashboard can clear its browser session cookie without contacting the authorization server. That signs out the browser but leaves a stolen refresh token usable. If the dashboard promises server-side sign-out, keep the refresh credential long enough to request revocation, or arrange an administrative operation keyed by the dashboard’s sign-in record. Handle a failed revocation call explicitly; clearing the cookie is not proof that the call worked.

For a confidential client, a standard OAuth revocation request looks like this. Run it only against a test issuer with a disposable credential.

```bash
curl --silent --show-error --fail-with-body \
  --user "$DASHBOARD_CLIENT_ID" \
  --data-urlencode "token=$REFRESH_TOKEN" \
  --data-urlencode 'token_type_hint=refresh_token' \
  "$ISSUER/oauth2/revoke"
```

`token_type_hint` helps the server look up the credential; it is not an authorization check. A successful OAuth revocation response can also mean the token was already invalid or unknown. Do not use that response to prove a token was previously active. Verify sign-out with a refresh attempt in a test, and test API access separately.

### Not Proof That a Token Was Stolen

A spent credential arriving again is evidence of reuse, not evidence of who reused it. Two API calls may discover an expired access token at the same time. A successful refresh response may also be lost after the database commits. The dashboard then has the old refresh token but no knowledge of its replacement.

Coordinate renewal so one request performs it and others wait for its result. In a multi-instance dashboard, a lock in one JVM is not enough; coordinate through the shared session store or a single owner per session. Disable blind transport retries for refresh. If the response is lost and the new credential cannot be recovered, strict rotation may require the user to sign in again. A grace window for repeated credentials is a different security policy: it can also give a thief time to reuse one.

### Not a Replacement for Protecting Credentials

TLS protects tokens in transit; it does not protect them after a handler logs a form body. Keep refresh tokens on the dashboard server when that architecture is available, and keep raw values out of metrics, traces, URLs, and support exports. Record a family ID and a reason code such as `replay_detected` instead. If your authorization service stores token values in addition to the digest ledger, protect that store and its backups too. The ledger’s digest does not remove the other copy.

**Key points**
- Browser logout, renewal revocation, and API rejection are distinct effects.
- Treat reuse as a security signal that can also come from client concurrency or a lost response.
- Protect every place that handles a raw token, not just the database ledger.

## Putting It All Together

Pick a production contract before writing the logout button. For the dispatch dashboard: access tokens last five minutes; each device family expires eight hours after sign-in; every refresh spends the old credential; replay closes the family; and the Dispatch API validates JWTs locally. Operations can say, “Renewal stops when revocation commits. A token already issued can still work until its expiry, subject to the API’s configured clock tolerance.” If that statement is unacceptable for a particular endpoint, choose an online check there and test its failure mode.

```mermaid
sequenceDiagram
    participant D as Dashboard
    participant A as Auth server
    participant O as Operations
    participant P as Dispatch API
    D->>A: Refresh with token one
    A-->>D: Return token two and access
    O->>A: Revoke dashboard family
    A-->>O: Confirm committed revocation
    D->>A: Refresh with token two
    A-->>D: Return invalid_grant
    D->>P: Send issued access token
    P->>P: Validate JWT and check authorization
    P-->>D: Return API response
```
1. Dashboard sends token one to Auth server. Auth server checks the client, locks the family, and spends token one.
2. Auth server returns token two and an access token after committing. Token two is now the only credential in that family that could renew.
3. Operations asks Auth server to revoke the dashboard family. Auth server takes the same family lock that refresh uses.
4. Auth server confirms committed revocation to Operations. A refresh that acquires the lock after this commit cannot issue tokens for that family.
5. Dashboard tries token two. It is an unspent credential in a revoked family, which is not sufficient for renewal.
6. Auth server returns `invalid_grant` to Dashboard. Dashboard clears its refresh state instead of retrying the grant.
7. Dashboard sends an already-issued access token to Dispatch API. Revocation at Auth server has not altered the token.
8. Dispatch API applies local JWT validation. It can accept the token while it is valid and authorized for the operation, but rejects it once it expires beyond the allowed clock tolerance.

Exercise that sequence against PostgreSQL, not only against an in-memory store. Use two independent transactions for the concurrent-refresh test. Hold the family lock in the first while the second begins; then release it by committing, rather than hoping a sleep creates the race. Assert that at most one rotation succeeds and, under strict replay policy, that the committed replay decision closes the family. Also race administrative revocation against refresh: if revocation commits first, refresh must fail; if refresh commits first, revocation must close the new credential too.

Test the boundaries separately. Use a controllable clock to check the family deadline and access-token expiry. Simulate a committed refresh whose response the client never receives, and check that the client does not retry indefinitely. For an introspecting API, test both an inactive token and an unreachable introspection endpoint. Collect refresh failures by reason, replay counts, family lock wait times, and introspection latency without tagging metrics with token or family IDs. A burst of replay events after a dashboard deployment may indicate a broken retry policy; investigate before assuming credential theft.

**Key points**
- Write separate promises for when renewal stops and when API access stops.
- Test committed state, duplicate requests, and lost responses, not just successful HTTP responses.
- Measure contention and dependency failures without recording credentials.
