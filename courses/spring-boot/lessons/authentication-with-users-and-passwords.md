# Authentication with Users and Passwords

At 9 a.m., an employee opens the staff portal and sees another employee’s name on the account page. The page trusts an `X-User` header sent by the browser. Anyone who can change the header can become someone else.

The team replaces the header with a sign-in form. Now an employee submits a username and password. The server looks up the account and checks the submitted password against a stored hash, a one-way representation of the password.

The server does not repeat that expensive check on every page. After a successful sign-in, it keeps the verified identity in a server-side session. The browser carries a cookie containing the session identifier, not the password.

The account page now gets the employee’s name from Spring Security. An incorrect password never reaches the account controller, and an old session identifier is replaced at sign-in. The team can trace both behaviors without logging a single credential.

**Username-and-password authentication is the process of verifying a submitted password against a stored password hash and establishing the matching account as the caller’s identity.**

## From Credentials to Identity

The question for the account page is not “What username did the browser send?” It is “Which identity has the server verified for this request?” The username on the sign-in form is a claim. The username on the account page comes from the result of checking that claim.

Authentication answers *who is calling*. Authorization answers *whether that caller may do something*. The rule for `/account` requires an authenticated caller. It does not need a role hierarchy to make that decision.

Spring Security represents the caller with an `Authentication` object. Before verification, that object can carry the claimed username and submitted password. After verification, it carries a trusted principal, meaning the representation of the signed-in caller, and any granted authorities, meaning permission labels available for authorization. A `SecurityContext` holds the current authentication.

```mermaid
flowchart TD
    Form["Sign-in form"] --> Check["Account and password checks"]
    Check -->|Authentication fails| Reject["Sign-in rejected"]
    Check -->|Authentication succeeds| Identity["Verified identity"]
    Identity --> Session["Server-side session"]
    Session --> Page["Account page"]
```

1. **Sign-in form** sends the claimed username and password to the server.
2. **Account and password checks** look up the account, check its status, and verify the submitted password.
3. If credential authentication fails, **Sign-in rejected** returns the browser to sign-in without establishing a new identity.
4. If authentication succeeds, **Verified identity** represents the account the server has verified.
5. **Server-side session** keeps that identity across requests so page views do not repeat password verification.
6. **Account page** reads the verified identity restored from the session, not a username supplied for that page view.

The persistent account record and the session record solve different problems. The account record makes the next sign-in possible; it contains the password hash. The session record remembers that a sign-in already happened; it should not contain the submitted password. Changing the account record does not, by itself, rewrite every session that was created from it.

This design fits a browser portal that owns its sign-in flow and can keep server-side sessions. It has a cost: the portal must manage credential storage, session expiration, and account recovery. If your organization already owns employee sign-in in a central identity system, decide whether this portal should collect passwords at all before building the form.

**Key points**
- Treat a submitted username as a claim until the password check succeeds.
- Read the verified principal from Spring Security, not request headers or parameters.
- Store password hashes for future sign-ins and session state for subsequent requests.

## Build the Staff Portal

Use Java 25 with a Spring Boot `4.2.0` application and the `spring-boot-starter-webmvc` and `spring-boot-starter-security` dependencies. Put each public type in its own file under `src/main/java/com/example/portal/`. The application uses Spring Security’s generated sign-in page so the example can focus on credential verification.

```java
package com.example.portal;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class PortalApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(PortalApplication.class, arguments);
    }
}
```

A `UserDetailsService` is the account lookup interface. It loads the password hash, account status, and authority labels that Spring Security needs to make a decision. It does not compare passwords. That job belongs to a `PasswordEncoder`, which can create a stored representation with `encode` and check a submitted password against that representation with `matches`.

The example uses a `DelegatingPasswordEncoder` created by `PasswordEncoderFactories`. A stored hash has an algorithm identifier at the front, such as `{bcrypt}`. When checking a password, the delegating encoder reads that identifier and selects the matching implementation. Keeping the identifier lets you read hashes made with different algorithms without guessing which one produced each value.

```java
package com.example.portal;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.authentication.dao.DaoAuthenticationProvider;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.crypto.factory.PasswordEncoderFactories;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class PortalSecurityConfiguration {

    @Bean
    PasswordEncoder passwordEncoder() {
        return PasswordEncoderFactories.createDelegatingPasswordEncoder();
    }

    @Bean
    UserDetailsService portalUsers(PasswordEncoder passwordEncoder) {
        return new InMemoryUserDetailsManager(
                User.withUsername("alex")
                        .password(passwordEncoder.encode("local-demo-only"))
                        .roles("STAFF")
                        .build());
    }

    @Bean
    SecurityFilterChain portalSecurity(
            HttpSecurity http,
            UserDetailsService portalUsers,
            PasswordEncoder passwordEncoder) throws Exception {

        var provider = new DaoAuthenticationProvider(portalUsers);
        provider.setPasswordEncoder(passwordEncoder);

        return http
                .authenticationProvider(provider)
                .authorizeHttpRequests(requests -> requests
                        .dispatcherTypeMatchers(jakarta.servlet.DispatcherType.ERROR).permitAll()
                        .requestMatchers("/account").authenticated()
                        .anyRequest().denyAll())
                .formLogin(form -> form.permitAll())
                .build();
    }
}
```

The literal `local-demo-only` is a disposable classroom password. The example stores the account in memory and encodes the password at startup. Do not deploy it with that account. A real account store saves a hash when the password is set and reads that hash at sign-in.

A `SecurityFilterChain` is the ordered set of security filters for a request. The configuration registers a `DaoAuthenticationProvider`, which verifies credentials by looking up account data and checking the password. `formLogin` adds the browser sign-in flow and permits access to its endpoints. `/account` requires an authenticated caller; everything else is denied unless another rule permits it. Alex has the `ROLE_STAFF` authority, but this particular rule does not check it.

The wrong controller below is a standalone example of the original trust mistake. It has no controller annotation so it cannot register a second `/account` route when you copy the lesson files.

```java
package com.example.portal;

import org.springframework.web.bind.annotation.RequestHeader;

public class HeaderBasedAccountExample {

    public String account(@RequestHeader("X-User") String claimedUsername) {
        return "Signed in as " + claimedUsername; // Wrong: the caller sets this value.
    }
}
```

Even if a security filter requires sign-in, Alex could send `X-User: priya`. The wrong controller would attribute the request to Priya. The correct controller takes a `Principal`, the Java interface that exposes the caller’s name. Spring MVC resolves it from the secured servlet request.

```java
package com.example.portal;

import java.security.Principal;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class AccountController {

    @GetMapping("/account")
    public String account(Principal principal) {
        return "Signed in as " + principal.getName(); // Use the verified caller.
    }
}
```

```mermaid
flowchart LR
    Anonymous["Anonymous browser"] --> Account["GET /account"]
    Account --> Form["Sign-in page"]
    Form --> Submit["POST /login"]
    Submit -->|Invalid| Form
    Submit -->|Valid| Return["Return to /account"]
    Return --> Controller["AccountController"]
```

1. **Anonymous browser** requests **GET /account** without a signed-in session.
2. **GET /account** requires authentication, so Spring Security saves the request for the browser flow and redirects to **Sign-in page**.
3. **Sign-in page** submits the username and password to **POST /login**.
4. If the credentials are invalid, **POST /login** redirects back to **Sign-in page** with an error indicator.
5. If the credentials are valid, **POST /login** establishes the signed-in session and redirects the browser to **Return to /account**.
6. **Return to /account** is a new request. **AccountController** receives the restored principal and returns `Signed in as alex`.

Run `mvn spring-boot:run`, open `http://localhost:8080/account`, and sign in with `alex` and `local-demo-only`. Start at `/account` rather than going straight to `/login` so there is a saved request to return to. Try a wrong password first. The failure stays in the filter chain; it never invokes `AccountController`.

**Key points**
- `UserDetailsService` loads account data; `PasswordEncoder` checks the password.
- Form sign-in handles `POST /login` in a security filter, not in an MVC controller.
- A protected controller still has to use the verified principal to identify its caller.

## Under the Hood

### What Startup Builds

Spring creates the encoder and the in-memory account service as beans. Building the account service encodes the demo password once. Building the `SecurityFilterChain` configures the filters, registers the provider, and makes a `ProviderManager` available to the login filter as its `AuthenticationManager`, the interface that accepts an authentication attempt.

The servlet container runs `DelegatingFilterProxy` as part of its filter chain. That proxy delegates to Spring Security’s `FilterChainProxy`, which selects the first matching `SecurityFilterChain` for each request. The filter instances are built at startup and reused. The login filter creates a credential token for each sign-in submission it processes. Other requests can restore an existing security context from the session. Do not store per-request identity in a filter field.

### What a Sign-In Request Does

Use `/account` as the starting point. On the first request, `SecurityContextHolderFilter` arranges for the security context to be available from a `SecurityContextRepository`, the abstraction for loading and saving it. The default repository delegates to a request-attribute repository and an HTTP-session repository. Request attributes make a saved context available within the same request, including another dispatch of that request. The HTTP session can carry the context into a later browser request.

The anonymous request has no authenticated principal that satisfies the rule. `AuthorizationFilter` denies access, and `ExceptionTranslationFilter` starts the login flow. It uses `HttpSessionRequestCache` to save the original destination and a `LoginUrlAuthenticationEntryPoint` to redirect to `/login`. The saved destination and the security context serve different purposes: one says *where to go afterward*; the other says *who signed in*.

The generated form includes a CSRF token. A CSRF token is a value the application checks on a state-changing browser request to distinguish its own form submission from a cross-site request that merely carries the browser’s cookies. `CsrfFilter` checks the token before the login filter processes the form. A missing or invalid token can therefore stop the request before any account lookup.

```mermaid
sequenceDiagram
    participant F as Login filter
    participant M as Manager
    participant P as Provider
    participant U as Users
    participant E as Encoder
    F->>M: Authenticate credential token
    M->>P: Authenticate supported token
    P->>U: Load account by username
    U-->>P: Return account and hash
    P->>E: Check password against hash
    E-->>P: Return match result
    P-->>M: Return verified token
    M-->>F: Return token without password
```

1. **Login filter**, a `UsernamePasswordAuthenticationFilter`, reads the `username` and `password` form parameters and passes an unauthenticated `UsernamePasswordAuthenticationToken` to **Manager**.
2. **Manager**, the `ProviderManager`, calls **Provider** because `DaoAuthenticationProvider` supports that token type.
3. **Provider** asks **Users**, the configured `UserDetailsService`, to load the account by username.
4. **Users** returns a `UserDetails` object with the stored hash, account flags, and authority labels. It does not need the submitted password.
5. **Provider** checks the account’s pre-authentication conditions and asks **Encoder** to run `matches` against the stored hash.
6. **Encoder** returns the match result. The success path continues only if the password matches and the remaining account checks pass.
7. **Provider** returns a verified token to **Manager**. The trusted principal comes from the account data, not from the raw form input.
8. **Manager** erases credentials from the result by default before returning it to **Login filter**. With the example’s principal, this also clears its password field.

The provider’s flow comes from `AbstractUserDetailsAuthenticationProvider`. Account checks before the password comparison include whether the account is enabled, unlocked, and not expired. The credentials-expired check follows the password comparison. For an account that passes the pre-authentication checks, a password mismatch raises `BadCredentialsException`. If the account is missing, the provider reports bad credentials by default and performs a dummy password comparison to reduce the timing difference. The sequence diagram shows the successful path through the chain-local provider. On `BadCredentialsException`, the chain’s `ProviderManager` also tries its parent, whose DAO provider is configured from the same `UserDetailsService` bean. A wrong password or unknown username can therefore cause a second lookup and password comparison. Do not expose different public messages for known and unknown usernames.

### What Happens After the Match

`UsernamePasswordAuthenticationFilter` inherits the success flow from `AbstractAuthenticationProcessingFilter`. Before completing authentication, that flow invokes a `SessionAuthenticationStrategy`. In this servlet application, the default session-fixation protection changes the identifier of an existing session using the servlet request’s `changeSessionId()` method. Session fixation is an attack in which someone tries to make a victim authenticate using a session identifier the attacker already knows. Rotating the identifier makes the previous one unusable for the signed-in session.

The success flow sets the returned authentication on a security context, makes the context current through `SecurityContextHolder`, and explicitly saves it through the configured repository. Saving matters: setting the holder alone would make the identity available on the current request, but would not make it available after a redirect. The success handler then uses the saved destination to redirect the browser back to `/account`.

For this synchronous MVC flow, the login filter, account lookup, and password computation run on the servlet request thread. `SecurityContextHolder` uses thread-local storage by default, which associates the current context with that thread while the request runs. Spring Security clears the holder when the request unwinds so the next request using the same thread cannot inherit Alex’s identity.

On the second `GET /account`, the session repository loads the saved context as needed. The authorization rule now sees a verified caller, the secured request exposes that caller as a principal, and Spring MVC invokes `AccountController`. The password encoder is not called again for that page view.

### See It Yourself

Set the following in a local `application.yml` while you trace the lesson:

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
```

Make one anonymous visit to `/account`, one failed sign-in, and one successful sign-in. The filter trace shows which filters execute for each request. In a debugger, break at `UsernamePasswordAuthenticationFilter.attemptAuthentication`, `ProviderManager.authenticate`, and `AbstractAuthenticationProcessingFilter.successfulAuthentication` in that order. Only the successful attempt reaches the last breakpoint. In the browser’s network inspector, compare the session cookie before and after sign-in without copying its value into logs or screenshots.

**Key points**
- Startup builds reusable filters and providers; each sign-in creates its own credential token.
- The provider checks the password and account status before returning a trusted authentication.
- The success flow rotates an existing session identifier and saves the context before redirecting.
- The next request restores the identity from the session without checking the password again.

## Operating Password Sign-In

### Keep Password Checks Expensive, Not Unbounded

A password hash should be expensive enough that someone who steals the stored hashes cannot cheaply try many guesses offline. A salt, a random value included when creating the representation, means two accounts with the same password need not have the same stored hash. The encoder reads the stored representation, including the information it needs to repeat the check. That is why encoding the submitted password again and checking string equality is wrong.

```java
package com.example.portal;

import org.springframework.security.crypto.password.PasswordEncoder;

public final class PasswordComparison {

    private final PasswordEncoder passwordEncoder;

    public PasswordComparison(PasswordEncoder passwordEncoder) {
        this.passwordEncoder = passwordEncoder;
    }

    public boolean wrong(CharSequence submitted, String storedHash) {
        return passwordEncoder.encode(submitted).equals(storedHash); // Wrong: a new salt.
    }

    public boolean correct(CharSequence submitted, String storedHash) {
        return passwordEncoder.matches(submitted, storedHash); // Read the stored salt.
    }
}
```

This comparison example belongs in a lesson, not in `AccountController`. The configured provider already does the right comparison and performs account checks around it. At account creation or password change, call `encode` and store the full result, including the algorithm identifier. At sign-in, load that result unchanged. Do not trim or lowercase the submitted password. If you migrate a store, verify its column can hold the full representation without truncation.

The same cost that slows offline guessing consumes CPU on your servers. Invalid attempts consume it too. If many attempts arrive together, password work can occupy request threads while account lookups contend for database connections. Moving to virtual threads does not add CPU capacity for hashing. Measure successful and failed sign-ins at realistic concurrency, and leave headroom for traffic to the rest of the portal.

```mermaid
flowchart TD
    Attempt["Login attempt"] --> Budget["Rate limit"]
    Budget -->|Over limit| Reject["Reject early"]
    Budget -->|Within limit| Verify["Account lookup, account checks, and password work"]
    Verify -->|Authentication fails| Failure["Reject sign-in"]
    Verify -->|Authentication succeeds| Session["Save signed-in context in session"]
```

1. **Login attempt** arrives at the service that owns sign-in.
2. **Rate limit** checks how many attempts it will admit over a time window before doing expensive work.
3. **Reject early** stops an over-limit request before it consumes account lookup and hashing capacity.
4. **Account lookup, account checks, and password work** form the credential-verification stage. It can include a dummy comparison for a missing account or another lookup and comparison if the manager falls back to its parent.
5. **Reject sign-in** does not establish a new authenticated context. Configure the production failure response and page so they do not disclose whether the account exists.
6. **Save signed-in context in session** persists the verified identity. If a session already exists, the default session-fixation strategy changes its identifier before the context is saved.

The limiter in the diagram is a production addition; the small portal does not implement it. Use a mix of signals rather than relying on an IP address alone. Many employees can share one office IP, and attackers can distribute attempts across many IPs. A rigid per-account lockout also lets someone lock out a colleague. Track admitted and rejected attempts, lookup latency, and password-check latency without using raw usernames as metric labels.

### Treat the Session as a Credential

Use HTTPS for the entire portal, not only `/login`. A captured session cookie can let someone reuse an already authenticated session without knowing the password. For an HTTPS deployment, set explicit session policy in `application.yml`:

```yaml
server:
  servlet:
    session:
      timeout: 20m
      cookie:
        http-only: true
        secure: true
        same-site: lax
```

`http-only` prevents normal browser scripts from reading the cookie; it does not stop a malicious script from sending requests as the current user. `secure` restricts cookie transmission to secure requests; don't apply that production setting to the plain HTTP classroom run. `same-site: lax` restricts when the browser sends the cookie on cross-site requests, but it does not replace the CSRF token. The `20m` timeout is an inactivity limit, not a requirement to reauthenticate after 20 total minutes.

By default, the example uses the servlet container’s session storage. With two replicas and no shared session storage or routing affinity, a browser can sign in on one replica and appear anonymous on the next. Routing affinity keeps requests for a session on one replica but does not protect that session if the replica goes away. A shared store changes the failure mode: it preserves sessions across replica replacement but adds a network dependency to requests that restore an identity.

Decide how to revoke sessions when an employee is disabled or a password is reset after suspected compromise. The next password sign-in reads the updated account, but an existing session does not rerun the provider’s account checks on every page view. If revocation must take effect immediately, make session invalidation part of the account-change operation and test it across replicas. Never log submitted passwords, stored hashes, CSRF tokens, or session identifiers.

**Key points**
- Call `matches` for verification; store the full encoded value when setting a password.
- Limit attempts before expensive lookups and hashing, and measure failed sign-ins under load.
- Use HTTPS and choose a session storage strategy before deploying multiple replicas.
- Treat account updates and session revocation as separate operations that may need coordination.

## What Username-and-Password Authentication Is NOT

```mermaid
flowchart TD
    SignIn["Successful password sign-in"] --> Identity["Verified identity"]
    Identity --> Rule["Access rule"]
    Rule -->|Allowed| Action["Protected action"]
    Rule -->|Denied| Refuse["Access refused"]
```

1. **Successful password sign-in** means the password matched and the applicable account checks passed.
2. **Verified identity** identifies the caller; it does not grant access to every operation.
3. **Access rule** evaluates what that caller may do at a protected endpoint.
4. **Protected action** runs if the caller satisfies the rule.
5. **Access refused** is the right outcome for a signed-in caller who fails the rule. The sign-in itself can still have succeeded.

### Not an Authorization Policy

Spring Security represents Alex’s `STAFF` role with the `ROLE_STAFF` authority; it is not a blanket permission. `/account` uses `.authenticated()`, so any signed-in account can use it. If the portal gains a payroll export, write a separate access rule for that operation. A higher-cost password hash does nothing to prevent a signed-in employee from reaching an endpoint that is missing an authorization rule.

### Not Password Encryption

Encryption is reversible with the right key. Password verification needs no operation that recovers the original password. If Alex forgets it, the portal should let Alex establish a new one through a separate recovery flow. If you can email Alex the old password, your application has retained something it should not be able to recover.

### Not Proof of Who Is at the Keyboard

A successful password check shows that the caller supplied a password the verifier accepts for the account. It cannot tell whether the caller obtained it from the account owner, a reused password exposed elsewhere, or a phishing page. Multifactor authentication asks for evidence beyond the password. If payroll changes require stronger proof, don’t treat an ordinary portal session as sufficient just because the sign-in succeeded.

**Key points**
- Authentication establishes identity; authorization controls individual actions.
- Password recovery means setting a new password, not retrieving the old one.
- A valid password is evidence of credential possession, not proof of the human’s identity.

## Putting It All Together

Verify the whole round trip rather than just the response to `POST /login`. A browser redirect is not proof of success: failed sign-in redirects too. The useful assertion is that a later request with the resulting session reaches `/account` as Alex, while a later request without that session does not.

```mermaid
flowchart TD
    Start["Fresh browser"] --> Denied["Account redirects"]
    Denied --> Wrong["Wrong password fails"]
    Wrong --> Right["Correct password succeeds"]
    Right --> Named["Account names Alex"]
    Named --> Logout["Sign out"]
    Logout --> Again["Browser's next GET /account redirects"]
```

1. **Fresh browser** starts without the portal’s session cookie.
2. **Account redirects** confirms the account route requires authentication and starts the sign-in flow.
3. **Wrong password fails** confirms that a rejected attempt does not grant access; try the account route again to check.
4. **Correct password succeeds** establishes a signed-in session and returns the browser to its saved destination.
5. **Account names Alex** confirms the controller sees the verified principal. Reload the page to check that the identity survives a new request.
6. **Sign out** submits the logout form. With the default form-login setup, visiting `/logout` displays the confirmation page; submitting it performs logout.
7. **Browser’s next GET /account redirects** confirms that the browser is no longer authenticated. Separately assert that the pre-logout session was invalidated to verify server-side revocation.

You can also check the original header mistake without a browser. With the portal running locally, send a fresh request that claims to be Alex but carries no session:

```bash
# A caller-controlled header does not establish identity.
curl --include --header 'X-User: alex' http://localhost:8080/account

# No CSRF token: the request is rejected before password verification.
curl --include \
  --data 'username=alex&password=local-demo-only' \
  http://localhost:8080/login
```

The first request redirects to sign-in. The second is forbidden in this configuration; it has not exercised the password comparison at all. Use the generated form for the wrong-password test so you know the request gets past CSRF validation and reaches the provider.

For a persistent implementation, replace `InMemoryUserDetailsManager` with a `UserDetailsService` that loads one account by username and returns its stored hash and current account flags. Keep password creation and updates on the write path. The provider still checks credentials, the filter still establishes the session, and the controller still consumes the verified principal. Test account disablement and session revocation separately: one determines whether a new sign-in succeeds, and the other determines whether an old session still works.

The finished portal has three clear handoffs: account lookup returns the data needed to verify a credential, Spring Security establishes and remembers the identity, and the controller uses that identity without accepting a substitute from the caller. When a sign-in breaks, those boundaries tell you where to look: request validation, credential verification, or session persistence.

**Key points**
- Verify both the sign-in result and a later request that depends on the session.
- A missing CSRF token tests request rejection, not password verification.
- Replace the demo account store without moving credential checks into controllers.
