# Sessions and Remember-Me

A team ships a small ordering app on Friday. Login works, the dashboard loads, everyone goes home. On Monday the on-call engineer sees a spike in "please sign in again" screenshots. Nothing in the code changed, but the service was restarted three times over the weekend, and each restart invalidated every logged-in user at once. The fix turns out to be two unrelated settings: a signing key that is generated fresh at every boot, and a session store that lives inside one JVM.

The second complaint arrives later that week, from users who close the laptop at lunch and come back after dinner. Their session is gone after thirty minutes, which is the intended timeout, but the product owner wants people to stay signed in for a month on a device they trust. Turning the idle timeout up to thirty days lets abandoned sessions occupy server resources much longer and gives a stolen session ID a longer window of use. Activity can keep extending that window, while logout or explicit invalidation can end it early.

So there are two different questions hiding behind "stay logged in". The first is how the server remembers who you are across a handful of requests in one sitting. The second is how the server lets you come back tomorrow without typing a password again. Spring Security answers them with two mechanisms that look similar in a browser and are almost nothing alike underneath: the HTTP session, and the remember-me cookie.

The session is server-side state keyed by an opaque identifier. A typical servlet container receives it in `JSESSIONID`; Spring Session defaults to `SESSION` unless configured otherwise. The remember-me cookie carries a credential that the server can verify to rebuild an `Authentication`. The signed variant needs no per-cookie record, but still uses the current user details and the configured key.

This lesson covers both, in the order they happen: how a login creates a session, how a session is loaded on the next request without reloading the user or rechecking the password, how Spring Security protects the session id when it changes at login, what the remember-me cookie actually contains, and why the persistent-token variant is the one you should ship.

**A session is server-side state identified by an opaque cookie, and remember-me is a long-lived cookie that lets the server rebuild an authentication on a later visit.**

## The Problem: HTTP Forgets, and Users Notice

HTTP has no concept of a conversation. Each request arrives with method, path, headers and body, and nothing else. If your controller needs to know that the request came from Ada and not from Bob, that fact has to travel with the request or be looked up from something that does travel with it.

A bare username in a cookie is a claim, not proof of identity. Instead, the browser presents an unguessable session ID and the server uses its session store to find the corresponding `HttpSession`. The ID contains no user data, but it is a secret bearer credential: anyone who presents a valid authenticated session ID can generally use that session.

For session-backed authentication, Spring Security stores the `SecurityContext` under `SPRING_SECURITY_CONTEXT`. That context contains the current `Authentication`. Other security features can use separate session attributes, such as a CSRF token or a saved request.

```mermaid
flowchart TD
    A["Browser sends GET /orders with any available cookies"] --> B["Matching SecurityFilterChain runs"]
    B --> C{"Session restores an Authentication?"}
    C -->|"yes"| F["Authorization allows an authenticated user"]
    C -->|"no"| E{"Remember-me result if enabled"}
    E -->|"auto-login succeeds"| F
    E -->|"no authentication; normal fallback"| D["Authorization denies anonymous access; form-login entry point redirects"]
    E -->|"persistent token mismatch"| X["CookieTheftException"]
    F --> G["Controller runs as the authenticated user"]
```

1. The browser sends `GET /orders` with any applicable session and remember-me cookies.
2. Spring Security runs the filters in the matching `SecurityFilterChain`.
3. When the context is needed, the repository can restore it from `SPRING_SECURITY_CONTEXT` in a valid session. That does not recheck the password or reload the user, although the session store itself may require remote I/O.
4. If there is no authentication, the remember-me filter tries auto-login when enabled. An absent, expired or revoked cookie normally leaves the request unauthenticated; a persistent token mismatch raises `CookieTheftException`.
5. On the normal path, authorization then checks `/orders`. An authenticated user reaches the controller, where `SecurityContextHolder.getContext().getAuthentication().getName()` returns the username. An anonymous user is sent to the form-login entry point.

The session cookie deserves two settings that many teams leave at defaults. `HttpOnly` keeps JavaScript from reading it, which removes one class of cross-site scripting impact. On a production host, `Secure` prevents the browser from sending the cookie over plain HTTP. Put both in configuration rather than relying on container defaults you have not verified.

```yaml
server:
  servlet:
    session:
      timeout: 30m
      cookie:
        name: JSESSIONID
        http-only: true
        secure: true
        same-site: lax
```

The `timeout` is an idle timeout, not an absolute lifetime: Tomcat resets it on every request that touches the session. `same-site: lax` permits the cookie on qualifying cross-site top-level navigations, such as following a link with `GET`, while withholding it on cross-site subresource requests and normally on cross-site form `POST`s. That setting is a useful second line of defence alongside CSRF tokens, not a replacement for them.

**Key points**
- A session ID is an opaque lookup key and a secret bearer credential; keep it out of URLs and logs.
- The `SecurityContext` attribute holds the session-backed identity; other security features can store separate attributes.
- Set `http-only`, `secure` and `same-site` explicitly instead of trusting defaults.
- Session timeout is idle time, which is why a long timeout is not a "remember me" feature.

## Login: Creating the Session and the Remember-Me Cookie

A form login is a `POST /login` with `username` and `password` as form fields. Spring Security's `UsernamePasswordAuthenticationFilter` matches that path, reads the parameters, builds an unauthenticated `UsernamePasswordAuthenticationToken`, and hands it to the `AuthenticationManager`. When authentication succeeds, three things happen in a fixed order that matters: the session fixation strategy runs, the `SecurityContext` is saved through the `SecurityContextRepository`, and `RememberMeServices.loginSuccess` writes the remember-me cookie.

```mermaid
sequenceDiagram
    participant B as Browser
    participant F as UsernamePasswordAuthenticationFilter
    participant M as AuthenticationManager
    participant P as DaoAuthenticationProvider
    participant D as UserDetailsService
    participant S as SessionAuthenticationStrategy
    participant R as SecurityContextRepository
    participant K as RememberMeServices
    participant L as AuthenticationSuccessHandler
    B->>F: POST /login with credentials and CSRF token
    F->>M: authenticate with unauthenticated token
    M->>P: authenticate with DAO provider
    P->>D: loadUserByUsername
    D-->>P: UserDetails
    Note over P: Check password with PasswordEncoder
    P-->>M: authenticated token
    M-->>F: authenticated token
    F->>S: onAuthentication, rotate an existing valid session ID
    F->>R: saveContext, use or create the session
    F->>K: loginSuccess, issue cookie if requested
    F->>L: onAuthenticationSuccess
    L-->>B: 302 to saved request or default target, with applicable cookies
```

1. The browser posts the credentials to `/login`.
2. `UsernamePasswordAuthenticationFilter` reads them and calls `AuthenticationManager.authenticate`.
3. The manager selects a provider, which calls your `UserDetailsService.loadUserByUsername`.
4. The `UserDetails` comes back with the stored password hash and the user's authorities.
5. The provider compares the submitted password with the hash through the `PasswordEncoder` and returns an authenticated token with those authorities.
6. The filter calls the session authentication strategy before saving the context. The fixation strategy rotates an existing session's ID when the request presented a valid session ID.
7. The filter calls `RememberMeServices.loginSuccess` before invoking the success handler. When the service issues a remember-me cookie, it adds a separate `Set-Cookie` header. The default success handler redirects to a saved request, if applicable, or to `/`. The submitted password was in the POST body, not the URL.

The configuration that enables all of this is short, and the interesting part is the remember-me key.

```java
package com.example.security;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;

@Configuration
public class SecurityConfig {

    @Bean
    SecurityFilterChain filterChain(HttpSecurity http,
                                    @Value("${app.security.remember-me-key}") String rememberMeKey) throws Exception {
        http
            .authorizeHttpRequests(auth -> auth
                .requestMatchers("/login", "/css/**").permitAll()
                .anyRequest().authenticated())
            .formLogin(form -> form.permitAll())
            .rememberMe(remember -> remember
                .key(rememberMeKey)                              // survives restarts only if this is stable
                .tokenValiditySeconds(60 * 60 * 24 * 30)
                .rememberMeParameter("remember-me"))
            .sessionManagement(session -> session
                .sessionFixation(fixation -> fixation.changeSessionId())
                .maximumSessions(1)
                .maxSessionsPreventsLogin(false));
        return http.build();
    }

    @Bean
    UserDetailsService userDetailsService(PasswordEncoder encoder) {
        return new InMemoryUserDetailsManager(
            User.withUsername("ada").password(encoder.encode("s3cret")).roles("USER").build());
    }

    @Bean
    PasswordEncoder passwordEncoder() {
        return new BCryptPasswordEncoder();
    }
}
```

For signed remember-me, `.key(...)` supplies the key used to compute and verify the cookie signature. If no key is configured on the DSL, it generates a random one, so cookies signed with the previous key cannot restore a login after restart. Use a key from your secret store and keep the stored password hash stable across boots. This demo calls `encoder.encode("s3cret")` at each boot, producing a new salted BCrypt hash even when the key is unchanged.

`.tokenValiditySeconds` sets the cookie's maximum age. The default is 14 days. `.rememberMeParameter` sets the form field that the remember-me service checks. With `remember-me` configured, submit that name with a value such as `on`; the built-in service accepts `true`, `on`, `yes` or `1`. The default cookie name is also `remember-me`.

`TokenBasedRememberMeServices` issues a Base64-encoded value with the fields `username:expiryMillis:SHA256:signature`. It form-URL-encodes the fields before joining them. The signature is the hex SHA-256 digest of the username, expiry, stored password hash and configured key, separated by colons. On auto-login, the service checks the expiry, loads the current user details and recomputes the digest. There is no per-cookie row, and a changed password hash invalidates the old signature.

**Key points**
- Login order is: session fixation strategy, then save the context, then write the remember-me cookie.
- Signed remember-me cookies fail verification if the key changes, including when the DSL generates a fresh key after restart.
- The text token is stateless and signed, and changing the password kills it.
- The checkbox field name must match `rememberMeParameter`; default is `remember-me`.

## Under the Hood

In the default setup, `SecurityContextHolderFilter` asks the repository for a `DeferredSecurityContext` and installs it in the holder without resolving it. The older `SecurityContextPersistenceFilter` loaded the context eagerly before invoking the chain and automatically saved it on completion. The default `DelegatingSecurityContextRepository` tries request attributes first, then falls back to `HttpSessionSecurityContextRepository`. That defers this context lookup; it does not prevent other filters from accessing the session.

```mermaid
sequenceDiagram
    participant B as Browser
    participant H as SecurityContextHolderFilter
    participant C as SecurityContextHolder
    participant R as DelegatingSecurityContextRepository
    participant S as HttpSessionSecurityContextRepository
    participant M as RememberMeAuthenticationFilter
    participant Z as AuthorizationFilter
    participant O as Orders controller
    B->>H: GET /orders with a valid JSESSIONID
    H->>R: loadDeferredContext(request)
    R-->>H: DeferredSecurityContext
    H->>C: install deferred context
    H->>M: continue chain (other filters omitted)
    M->>C: getContext to check existing authentication
    C->>R: resolve deferred context on first access
    R->>S: fall back when no request-attribute context is present
    S-->>R: context from session
    R-->>C: resolved context
    C-->>M: context already has authentication
    M->>Z: skip auto-login and continue chain
    Z->>C: getContext for authorization
    C-->>Z: already resolved context
    Z->>O: allow the request to reach the controller
    O-->>B: 200 with the orders
```

1. The request reaches `SecurityContextHolderFilter` early in the chain.
2. The filter calls `loadDeferredContext` on the repository and gets back a supplier rather than a context.
3. The filter installs the deferred context in `SecurityContextHolder` and continues the chain without resolving it.
4. With remember-me enabled, `RememberMeAuthenticationFilter` checks for existing authentication before authorization. That check resolves the deferred context if nothing has resolved it already. If there is no request-attribute context, the repository reads `SPRING_SECURITY_CONTEXT` from the session.
5. The resolved context is cached. The remember-me filter skips auto-login when it finds authentication, and authorization can use that same context without another repository read. Other filters, including `ConcurrentSessionFilter`, can access the session independently.
6. `SecurityContextHolderFilter` clears the holder in `finally` when the chain returns or throws.

Deferred loading can avoid a session-store lookup when nothing in the chain asks for the context or accesses the session independently. A `permitAll()` rule does not guarantee that: remember-me can still resolve the context before authorization. Under the default explicit-save setup, `SecurityContextHolderFilter` does not save the context at the end of the request. Built-in filters and application code can call `SecurityContextRepository.saveContext(...)`; persistence across requests depends on the repository they use. HTTP Basic does not save authentication to an HTTP session by default.

Session fixation protection prevents a known pre-login ID from becoming a usable authenticated session ID. URL-based IDs are one potential source on deployments that accept them; Spring Security's default firewall rejects semicolons in request URLs. On successful login, `ChangeSessionIdAuthenticationStrategy` calls `request.changeSessionId()` when an existing session has a valid requested ID. If there is no session, there is nothing to rotate. The context save can create one, although a prior step such as concurrent-session registration can create it first.

With `maximumSessions(1)`, the composite session strategy checks the limit, applies fixation protection and registers the resulting ID, in that order. The limit strategy rejects the new login or marks an older session expired, depending on configuration. `ConcurrentSessionFilter` checks registered sessions on later requests, refreshes their last-request time, and logs out an expired session. Its default expiry strategy writes a response; configure `expiredUrl` or another expiry strategy for a redirect. With the local `SessionRegistryImpl`, register `HttpSessionEventPublisher` as a servlet listener so destroyed sessions are removed. `SpringSessionBackedSessionRegistry` with a principal-indexed repository gives replicas shared visibility, but does not make admission atomic.

Remember-me runs later in the chain than login. `RememberMeAuthenticationFilter` sits after the form login filter and before the anonymous filter. If the context is still empty at that point, it calls `RememberMeServices.autoLogin`, and if a `RememberMeAuthenticationToken` comes back it passes it to the `AuthenticationManager`, which routes it to `RememberMeAuthenticationProvider`. That provider compares the internal token's `keyHash` with the hash of its configured key and throws `BadCredentialsException` on a mismatch. After a coordinated key change, old signed cookies fail earlier, during verification by `TokenBasedRememberMeServices`. Built-in persistent cookies are not signed with this key, and changing it does not invalidate an existing authenticated session.

```mermaid
classDiagram
    class RememberMeServices {
        <<interface>>
        +autoLogin(request, response)
        +loginSuccess(request, response, auth)
    }
    class AbstractRememberMeServices
    class TokenBasedRememberMeServices
    class PersistentTokenBasedRememberMeServices
    class PersistentTokenRepository {
        <<interface>>
    }
    class RememberMeAuthenticationFilter
    RememberMeServices <|.. AbstractRememberMeServices
    AbstractRememberMeServices <|-- TokenBasedRememberMeServices
    AbstractRememberMeServices <|-- PersistentTokenBasedRememberMeServices
    PersistentTokenBasedRememberMeServices --> PersistentTokenRepository
    RememberMeAuthenticationFilter --> RememberMeServices
```

1. `RememberMeServices` supplies `autoLogin`, `loginSuccess` and `loginFail`.
2. `AbstractRememberMeServices` handles cookie parsing, login opt-in, construction of the internal `RememberMeAuthenticationToken`, and cookie cancellation on failure or logout.
3. `TokenBasedRememberMeServices` issues signed cookies and verifies their expiry and signature using current user details. It needs no per-cookie storage.
4. `PersistentTokenBasedRememberMeServices` adds a series-and-token lookup and rotation against a `PersistentTokenRepository`.
5. `PersistentTokenRepository` is the storage port; `JdbcTokenRepositoryImpl` and `InMemoryTokenRepositoryImpl` are the implementations shipped with Spring Security.
6. `RememberMeAuthenticationFilter` uses the `RememberMeServices` interface for either implementation. It also delegates token authentication to `AuthenticationManager` and saves a successful context through `SecurityContextRepository`.

A successful remember-me login produces a `RememberMeAuthenticationToken` with `isAuthenticated()` returning `true` and authorities obtained during auto-login. Spring Security still distinguishes it from full authentication: `authenticated()` accepts it, but `fullyAuthenticated()` does not. A rule that requires a recent password challenge needs a separate freshness check; full authentication alone does not prove when or how the user signed in.

### See It Yourself

Set `logging.level.org.springframework.security: TRACE` in `application.yml`. Startup logs show the configured chain, and TRACE shows filters being invoked at request time. To observe the deferred session lookup, break in `HttpSessionSecurityContextRepository.readSecurityContextFromSession`, not the legacy `loadContext` method. On a successful opted-in form login, inspect the response's `Set-Cookie` headers. The default signed remember-me cookie for `ada` decodes to `ada:expiryMillis:SHA256:signature`.

**Key points**
- `SecurityContextHolderFilter` loads the context lazily through a repository supplier.
- With the default explicit-save setup, setting authentication in the holder does not itself save the context. Built-in filters or application code can explicitly save it through the repository.
- When the fixation strategy rotates an existing ID, that happens before the context is saved.
- Remember-me reloads the user's authorities at auto-login and satisfies `authenticated()`, not `fullyAuthenticated()`.

## Persistent Tokens and Production Concerns

The signed cookie is a bearer credential with no built-in per-cookie revocation or rotation. A copy can be reused while it remains valid. Changing the password hash or signing key invalidates the signature, and disabling the account prevents standard auto-login. Persistent remember-me adds revocation and rotation by storing one row per issued series, not per physical device.

Use the persistent filter chain below in place of the preceding catch-all filter chain, not alongside it. Keep or supply a `UserDetailsService` and `PasswordEncoder`, and provide `spring-jdbc` and a configured `DataSource`.

| | `TokenBasedRememberMeServices` | `PersistentTokenBasedRememberMeServices` |
|---|---|---|
| Storage | no per-cookie record | one row per issued series in `persistent_logins` |
| Revocation | no built-in per-cookie revocation | delete the series to stop future auto-login |
| Reuse detection | none | token rotates during auto-login; a mismatch raises `CookieTheftException` |
| Cost on successful auto-login | user-details lookup and digest verification | token lookup and update, plus a user-details lookup |

The decoded persistent cookie contains `series:token`. The series identifies the issued record and stays the same during auto-login; a new opted-in form login can issue another series. The service replaces the token, updates `last_used` and sends a replacement cookie. A mismatch can indicate replay or two legitimate requests arriving with the same pre-rotation cookie. The built-in service removes that user's persistent tokens, cancels the presented browser cookie and raises `CookieTheftException`; it does not invalidate existing HTTP sessions.

```java
package com.example.security;

import javax.sql.DataSource;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.rememberme.JdbcTokenRepositoryImpl;
import org.springframework.security.web.authentication.rememberme.PersistentTokenRepository;

@Configuration
public class PersistentSecurityConfig {

    @Bean
    SecurityFilterChain persistentFilterChain(HttpSecurity http,
                                              PersistentTokenRepository tokens,
                                              UserDetailsService users,
                                              @Value("${app.security.remember-me-key}") String key) throws Exception {
        http
            .authorizeHttpRequests(auth -> auth.anyRequest().authenticated())
            .formLogin(form -> form.permitAll())
            .rememberMe(remember -> remember
                .key(key)
                .tokenRepository(tokens)          // persistent mode instead of the signed text token
                .userDetailsService(users)
                .tokenValiditySeconds(60 * 60 * 24 * 60))
            .sessionManagement(session -> session.maximumSessions(5));
        return http.build();
    }

    @Bean
    PersistentTokenRepository tokenRepository(DataSource dataSource) {
        JdbcTokenRepositoryImpl repository = new JdbcTokenRepositoryImpl();
        repository.setDataSource(dataSource);
        return repository;
    }
}
```

The table it expects is fixed; `JdbcTokenRepositoryImpl` has a `CREATE_TABLE_SQL` constant with the same shape, and `setCreateTableOnStartup(true)` will run it, which you should not enable outside a test.

```sql
create table persistent_logins (
    username  varchar(64) not null,
    series    varchar(64) primary key,
    token     varchar(64) not null,
    last_used timestamp   not null
);
```

Now the production failures, in the order they show up.

Default in-memory Tomcat sessions retain their attributes as objects in the JVM heap. Tomcat does not impose an 8 KB warning threshold or deserialize those sessions on each read. Large attributes still increase heap use and can add serialization and transfer costs when sessions are persisted, replicated or stored remotely.

In a cluster, in-memory sessions mean users bounce between instances and lose login on every hop unless the load balancer is sticky. Sticky sessions work until an instance dies; then those users are logged out. A shared store, such as Spring Session backed by Redis or JDBC, lets replicas resolve the same session. Requests that load or save sessions can incur remote I/O; the number of operations depends on the repository and how the request uses the session.

Remember-me cookies are long-lived credentials; both shared devices and copied cookies matter. Keep validity proportionate to the risk. To sign out everywhere, invalidate existing sessions and separately revoke remember-me credentials: delete the user's persistent tokens, or invalidate signed cookies through a password-hash change or an explicit revocation mechanism. Configure the remember-me cookie separately, for example with `useSecureCookie(true)` in an HTTPS deployment, and verify the emitted header.

Rotating the signing key prevents old signed remember-me cookies from establishing new authenticated sessions. The signed-cookie service rejects them during digest verification. Rotation neither terminates established sessions nor revokes built-in persistent remember-me cookies.

Finally, do not assume that because the session holds the username, the user's roles and status are current. They are a snapshot from when the authentication was built. A database demotion does not update that snapshot automatically; checks can continue using the old authorities until the context is refreshed or the session is invalidated.

**Key points**
- Persistent tokens give you revocation and theft detection that the text token cannot.
- Token is rotated on every auto-login; a mismatch is treated as a copied cookie.
- Behind a load balancer, in-memory sessions are lost when an instance fails or routing is not sticky, and in-memory session registries see only their own instance's sessions.
- The authorities in the session are frozen at login time, not read per request.

## What Sessions and Remember-Me Is NOT

### It is not a stateless API design

A session is server state with a client-side pointer. If your goal is a horizontally scaled API with no shared store, the session is the thing you are trying to avoid, and a signed token or a resource server is the tool for that job. Remember-me does not make an application stateless either: the persistent variant adds a database table, and the session still exists for the duration of the visit.

### Remember-me is not a second factor or an elevated identity

Ticking the box lets the browser skip the password form on a later visit, using authorities loaded at auto-login. Use `fullyAuthenticated()` to exclude remember-me from a sensitive endpoint. If the endpoint requires a fresh password challenge, check that separately.

### The session is not a cache for user data

Storing a full user entity or large object graph in a session raises its memory cost and, with a serialized store, can increase I/O and introduce compatibility problems across deployments. Store an identifier and the `Authentication`; look up the rest per request or cache it deliberately with an expiry.

**Key points**
- Sessions are stateful by definition; remember-me does not remove that.
- Use `fullyAuthenticated()` to exclude remembered users; add a freshness check when recent re-authentication is required.
- Keep the session small to limit heap use and, with serialized stores, I/O and compatibility costs.

## Putting It All Together

The full lifecycle fits in one picture: the visitor arrives anonymous, logs in and gets a session plus optionally a remember-me cookie, the session carries them through the visit, an idle timeout ends the session, and the remember-me cookie either rebuilds the authentication or expires.

```mermaid
stateDiagram-v2
    [*] --> Anonymous
    Anonymous --> LoggedIn: POST /login succeeds
    LoggedIn --> LoggedIn: request with valid session
    LoggedIn --> Remembered: session times out
    Remembered --> LoggedIn: valid remember-me cookie
    Remembered --> Anonymous: cookie missing, expired or revoked
    LoggedIn --> Anonymous: logout
    Anonymous --> [*]
```

1. A request can restore authentication from a valid session. If no mechanism establishes authentication, `AnonymousAuthenticationFilter` supplies an `AnonymousAuthenticationToken` when the context is resolved.
2. A successful `POST /login` saves the context in the session and issues a remember-me cookie if requested.
3. On later requests, restored session authentication takes precedence over remember-me. No password is rechecked, but restoring a shared session can require remote I/O.
4. Once the session is gone, remember-me can run on the next request if the context is empty. A successful auto-login saves a new context; the persistent service rotates its token during cookie processing.
5. Missing, expired or revoked cookies normally leave the request anonymous, and a protected form-login route then redirects to login. A persistent series-token mismatch instead raises `CookieTheftException`.
6. Standard logout invalidates the session and clears the security context. The configured remember-me services also cancel their cookie; a custom handler that only invalidates the session leaves that credential usable.

Invalidating only the session does not cancel a remember-me credential. Configure logout with `http.logout(logout -> logout.logoutUrl("/sign-out"))` on the same chain as remember-me. The built-in remember-me services participate as logout handlers and cancel the cookie. In persistent mode, when logout has an `Authentication`, the service also removes all persistent tokens for that username, not just the current series. Without an `Authentication`, cookie clearing alone does not revoke the stored token.

Sessions are server-side state behind a lookup cookie. Remember-me can establish a replacement session. Keep the key and password hashes stable for signed cookies, share session storage when replicas must resolve the same sessions, and verify the cookie flags and logout behavior for both credentials.

**Key points**
- The lifecycle is anonymous to logged in, with remember-me as the bridge after a timeout.
- Logging out must clear the remember-me cookie and, in persistent mode, the stored row.
- Both mechanisms need deliberate configuration for clusters, restarts and TLS.
