# Form Login and HTTP Basic

A dispatcher opens `/dispatch` to see orders waiting for pickup. The page is private. When the dispatcher arrives without signing in, you want the application to show a login form and, after a successful sign-in, take them back to the queue.

A warehouse script calls `/api/dispatch` for the same data. It needs a `200 OK` with JSON or a `401 Unauthorized` it can handle. If it follows a redirect and gets a `200 OK` with a login page, the HTTP call looks successful right up until the JSON parser sees HTML.

Both clients can use the same account lookup and password check. They differ in where they put the password, how the server asks for it, and what the client sends on the next request. Those differences determine which failures the client can recover from and how often the server has to verify a password.

Keep the two contracts separate: `/dispatch` redirects a browser and uses a session, while `/api/dispatch` challenges the script and checks credentials supplied on each request. Then a change to the login page cannot quietly change the API’s error response.

**Form login accepts credentials in a submitted web form and typically remembers the sign-in in a server-side session, while HTTP Basic accepts credentials in an HTTP `Authorization` header and can verify them independently on each request.**

## Give Each Client a Contract

Authentication answers “Who made this request?” Authorization answers “May that identity perform this action?” In this lesson, both dispatch endpoints require an authenticated identity. The point is to choose how each client supplies that identity and what happens when it fails to do so.

A redirect tells a client to request a different URL. For an unsigned browser visiting `/dispatch`, the redirect points to `/login`. A session is server-side state associated with an identifier; in this example, the browser sends that identifier in a cookie. Once sign-in succeeds, the server can find the authenticated identity using that identifier instead of asking for the password on each page.

An HTTP authentication challenge is a response header that tells a client which credentials to send. With Basic, the usual missing-credentials response is `401 Unauthorized` with `WWW-Authenticate: Basic realm="warehouse-api"`. The realm labels the protected area. The client sends `Authorization: Basic <value>`, where `<value>` is the Base64 encoding of `username:password`. Base64 changes the representation, not who can read it. Use HTTPS for both contracts.

A security filter chain is an ordered set of request-processing steps selected before a request reaches a controller. We use one chain for `/api/**` and a second for everything else. The first matching chain wins for each servlet dispatch. Authentication failure does not fall through to another chain, but a separate `ERROR` dispatch can match a different chain.

```mermaid
flowchart TD
    Request["Incoming REQUEST dispatch"] --> Match["Matches /api/**?"]
    Match -->|Yes| API["API chain"]
    Match -->|No| Browser["Browser chain"]
    API -->|GET /api/dispatch without credentials| Challenge["401 Basic challenge"]
    Browser -->|GET /dispatch without an authenticated session| Login["Redirect to /login"]
```
1. The incoming `REQUEST` dispatch reaches Spring Security before it reaches the dispatch controller.
2. The `/api/**` matcher selects the **API chain** for `/api` and paths below it. Other paths select the **Browser chain**.
3. An unauthenticated `GET /api/dispatch` receives a **401 Basic challenge**, not a redirect to a login page.
4. An unauthenticated `GET /dispatch` receives a **Redirect to /login**. The subsequent `GET /login` can display the form without requiring sign-in.

Basic does not require a challenge before the first authenticated call. A script that already knows the scheme can send the header immediately. Conversely, Basic does not inherently make a server stateless. Here, stateless means the API chain neither creates a session for its security context nor reads that context from an existing session. We configure that policy explicitly.

**Key points**
- Form login is a browser navigation flow; Basic is an HTTP credential scheme.
- Match chains by the contract a route promises, not by guessing what kind of client called it.
- Base64 is not encryption, and statelessness is a server policy, not a property of Basic.

## Build the Dispatch Application

Create a Spring Boot `4.2.0` project targeting Java 25 with the following Maven dependencies. Let Boot manage the Spring Security version rather than pinning individual Spring Security modules.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-security</artifactId>
    </dependency>
</dependencies>
```

Put the Java types in the same package, each in its own file. Use two throwaway identities so you can tell from the response which credentials authenticated the call. The code deliberately does not assign different permissions to those identities; the endpoint rules here require only that the caller be authenticated.

```java
package com.example.dispatch;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class DispatchApplication {

    public static void main(String[] args) {
        SpringApplication.run(DispatchApplication.class, args);
    }
}
```

```java
package com.example.dispatch;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.security.crypto.factory.PasswordEncoderFactories;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.www.BasicAuthenticationEntryPoint;

@Configuration(proxyBeanMethods = false)
public class DispatchSecurity {

    @Bean
    @Order(1)
    SecurityFilterChain apiSecurity(HttpSecurity http) {
        BasicAuthenticationEntryPoint challenge = new BasicAuthenticationEntryPoint();
        challenge.setRealmName("warehouse-api");
        challenge.afterPropertiesSet();

        http
            .securityMatcher("/api/**") // Select requests for this entire chain.
            .authorizeHttpRequests(rules -> rules.anyRequest().authenticated())
            .sessionManagement(session ->
                session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
            .requestCache(cache -> cache.disable())
            .exceptionHandling(exceptions -> exceptions.authenticationEntryPoint(challenge))
            .httpBasic(basic -> basic.authenticationEntryPoint(challenge));

        return http.build();
    }

    @Bean
    @Order(2)
    SecurityFilterChain browserSecurity(HttpSecurity http) {
        http
            .authorizeHttpRequests(rules -> rules
                .dispatcherTypeMatchers(jakarta.servlet.DispatcherType.ERROR).permitAll()
                .anyRequest().authenticated())
            .formLogin(form -> form.defaultSuccessUrl("/dispatch").permitAll())
            .logout(Customizer.withDefaults());

        return http.build();
    }

    @Bean
    PasswordEncoder passwordEncoder() {
        return PasswordEncoderFactories.createDelegatingPasswordEncoder();
    }

    @Bean
    InMemoryUserDetailsManager users(PasswordEncoder encoder) {
        UserDetails dispatcher = User.withUsername("dispatcher")
            .password(encoder.encode("demo-dispatch-password"))
            .roles("DISPATCH")
            .build();

        UserDetails warehouseJob = User.withUsername("warehouse-job")
            .password(encoder.encode("demo-job-password"))
            .roles("DISPATCH")
            .build();

        return new InMemoryUserDetailsManager(dispatcher, warehouseJob);
    }
}
```

An authentication entry point is the component that starts authentication when a request cannot proceed. The API installs the same Basic entry point in two places: the exception-handling configuration handles an unauthenticated request that reaches authorization, and `httpBasic` uses it when the Basic filter rejects credentials. This makes the challenge explicit on both paths.

A request cache holds details about a request that could not proceed before sign-in. The browser chain retains that feature so login can resume navigation. The API disables it: the script already knows which call it made and will decide whether to send it again. In the browser chain, `defaultSuccessUrl("/dispatch")` provides a fallback when there is no saved request. It does not force all successful sign-ins to land there.

```mermaid
flowchart TD
    Filter["FilterChainProxy (current dispatch)"] -->|API matcher matches| API["apiSecurity"]
    Filter -->|API matcher does not match| Browser["browserSecurity"]
    API --> Basic["Basic authentication"]
    Browser --> Form["Form authentication"]
    Basic --> Users["Shared user records"]
    Form --> Users
```
1. **FilterChainProxy** checks the configured chains in order for the current dispatch. **apiSecurity** comes first and is selected if its matcher accepts that dispatch.
2. **browserSecurity** has no chain-level restriction. It handles dispatches not selected by **apiSecurity**, including the initial dispatch to `/login` and Boot’s error redispatch to `/error`.
3. **apiSecurity** enables **Basic authentication**, which looks for an HTTP authorization header rather than a form submission.
4. **browserSecurity** enables **Form authentication**, which processes the login form rather than looking for Basic credentials.
5. Both **Basic authentication** and **Form authentication** use **Shared user records** through the authentication provider. A chain decides how credentials arrive, not which usernames exist.

The principal is the identity associated with an authenticated request. Spring MVC can pass it to a controller as a `Principal`. The controller returns its name only to make the example observable; it does not read passwords or decide how the caller signed in.

```java
package com.example.dispatch;

import java.security.Principal;
import java.util.Map;

import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class DispatchController {

    @GetMapping(path = "/dispatch", produces = MediaType.TEXT_PLAIN_VALUE)
    public String dispatchPage(Principal principal) {
        return "Dispatch queue: 3 orders ready. Signed in as " + principal.getName();
    }

    @GetMapping(path = "/api/dispatch", produces = MediaType.APPLICATION_JSON_VALUE)
    public Map<String, Object> dispatchApi(Principal principal) {
        return Map.of(
            "ordersReady", 3,
            "requestedBy", principal.getName()
        );
    }
}
```

Configure the server to listen only on loopback for this local HTTP exercise. Do not deploy the demo credentials or expose this listener to other machines.

```yaml
server:
  address: 127.0.0.1
  port: 8080
```

Run `mvn spring-boot:run` and open `http://127.0.0.1:8080/dispatch`. A fresh browser is redirected to Spring Security’s generated login page. Sign in as `dispatcher` with `demo-dispatch-password` and confirm that the queue page names `dispatcher`.

```bash
curl -i http://127.0.0.1:8080/dispatch
curl -i http://127.0.0.1:8080/api/dispatch
curl -i --basic --user warehouse-job http://127.0.0.1:8080/api/dispatch
```

The first call shows a redirect, the second shows the Basic challenge, and the third prompts for a password. Enter `demo-job-password` to see `200 OK` and JSON containing `ordersReady` and `requestedBy`. Repeat the third call with an incorrect password to see the API reject it with `401`. Using a prompt keeps the password out of the command you type.

**Key points**
- `securityMatcher` selects a whole chain; `authorizeHttpRequests` sets access rules inside it.
- Set the API entry point for both missing and rejected credentials when you want a consistent challenge.
- Set a browser success fallback without discarding the original destination.
- These identities are local fixtures, not production accounts or endpoint permissions.

## Under the Hood

At startup, the `SecurityFilterChain` bean methods configure and build their respective `HttpSecurity` instances. Each builds a `DefaultSecurityFilterChain`: a request matcher paired with an ordered list of servlet filters. These filter objects are constructed at startup, not for each request. The API list contains a `BasicAuthenticationFilter`; the browser list contains a `UsernamePasswordAuthenticationFilter` and a `DefaultLoginPageGeneratingFilter`.

The servlet container calls `DelegatingFilterProxy`, which delegates to the Spring-managed `FilterChainProxy`. `FilterChainProxy` selects the first matching chain from its ordered list and runs that chain’s filters. In this synchronous MVC example, the chain, password verification, and controller run on the request-handling thread. Once the response is sent, the worker thread can serve another request; it must not retain the previous caller’s identity.

A `SecurityContext` is a container for an `Authentication`, the object that represents an authentication request or its authenticated result. `SecurityContextHolderFilter` makes a context available through `SecurityContextHolder` and clears the holder when processing leaves the chain. The holder normally associates the context with the current thread. A `SecurityContextRepository` is the separate mechanism for loading or saving that context. The browser chain can recover it from the session across requests; the API chain does not use the session to recover it.

### Follow a Browser Sign-In

A fresh browser’s `GET /dispatch` reaches `AuthorizationFilter` without a signed-in identity. `ExceptionTranslationFilter`, which wraps downstream authorization, handles the denial. It uses `HttpSessionRequestCache` to save the original request, then invokes `LoginUrlAuthenticationEntryPoint` to redirect to `/login`. The saved entry is distinct from a successfully authenticated context: the server can have a session before anyone has signed in.

On `GET /login`, `DefaultLoginPageGeneratingFilter` writes the default page without a controller. The form posts to `/login` with `username`, `password`, and a hidden CSRF token. A CSRF token is a value the server uses to check that a state-changing request was prepared by a page that could obtain the token, not just sent by a browser that happened to attach a cookie. `CsrfFilter` checks the token before the login filter handles the submission. If it fails, password verification does not run.

```mermaid
sequenceDiagram
    participant Browser as Browser
    participant Gate as Gate
    participant Form as Form
    participant Manager as Manager
    participant Session as Session
    Browser->>Gate: GET /dispatch
    Gate->>Session: Save destination
    Gate-->>Browser: Redirect to /login
    Browser->>Form: GET /login
    Form-->>Browser: Login form with token
    Browser->>Form: POST /login with token
    Form->>Manager: Authenticate credentials
    Manager-->>Form: Authenticated identity
    Form->>Session: Save security context
    Form-->>Browser: Redirect to /dispatch?continue
    Browser->>Gate: GET /dispatch?continue with cookie
    Gate->>Session: Load security context
    Gate-->>Browser: Queue response
```
1. **Browser** asks **Gate** for `GET /dispatch`. **Gate** represents the browser chain’s context-loading and access-control steps.
2. **Gate** saves the destination in **Session** so a later sign-in knows where to resume. It redirects **Browser** to `/login` instead of running the controller.
3. **Browser** fetches `/login`. **Form** represents the filters serving and processing login. The page-generation filter returns the form to **Browser** with a token for the submission.
4. **Browser** posts credentials and the token to **Form**. Once the CSRF check passes, the login filter sends the extracted credentials to **Manager**.
5. **Manager** returns an authenticated identity to **Form**. The filter stores the security context in **Session** after applying the session authentication strategy.
6. **Form** redirects **Browser** to the saved URL, `/dispatch?continue` in this example. The default request cache uses `continue` to recognize the follow-up. This is a response to the login POST, not the original queue response.
7. **Browser** makes a new queue request with its session cookie. **Gate** reads the context from **Session**, permits the request, and returns the queue response produced by the controller.

The login filter’s `attemptAuthentication` method reads the username and password parameters and constructs an unauthenticated `UsernamePasswordAuthenticationToken`. It passes that token to `AuthenticationManager.authenticate`. In this setup, `ProviderManager` implements `AuthenticationManager` and delegates the username/password check to `DaoAuthenticationProvider`.

`DaoAuthenticationProvider` obtains the user record through `UserDetailsService`; here, `InMemoryUserDetailsManager` implements that interface. The provider uses `PasswordEncoder.matches` to compare the submitted password against the stored encoding. It does not encode the submitted password as if it were a new account password and compare two strings. A salted encoding, which carries a per-password random value, must be verified using the stored encoding.

On success, the login filter’s base class, `AbstractAuthenticationProcessingFilter`, runs the session authentication strategy before saving the authenticated context. With the default protection on a modern servlet container, an existing session gets a new identifier on sign-in. That prevents an identifier known before login from continuing to identify the newly signed-in session. `SavedRequestAwareAuthenticationSuccessHandler` then chooses the saved URL, or the configured fallback when there is none. A bad password instead follows the login failure handler to `/login?error` with the default page.

### Follow a Basic Request

Without an `Authorization` header, `BasicAuthenticationFilter` continues down the chain. `AuthorizationFilter` denies the unauthenticated request, and `ExceptionTranslationFilter` calls the configured `BasicAuthenticationEntryPoint`. No destination needs to be saved. If a request supplies Basic credentials that fail verification, the Basic filter itself invokes the configured entry point. Both paths give the script a `401` challenge here, but they originate in different filters.

When the header is present and contains Basic credentials, `BasicAuthenticationConverter` decodes the value and builds a `UsernamePasswordAuthenticationToken`. `BasicAuthenticationFilter` submits it to the same kind of manager and provider described for form login. On success, it sets the authenticated identity in the security context so authorization and MVC can use it on this request. With the stateless API configuration, the next independent request cannot recover that identity from the browser session; it must supply credentials again.

### See It Yourself

Temporarily add these levels to `application.yml` on your machine. Use the logs to see which filters run, and use the response headers to distinguish a missing-credentials challenge from a browser redirect. The example intentionally does not ask you to print authorization headers or request bodies into logs.

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
    org.springframework.security.web.authentication: DEBUG
```

Set breakpoints at `UsernamePasswordAuthenticationFilter.attemptAuthentication`, `BasicAuthenticationFilter.doFilterInternal`, and `ProviderManager.authenticate`. Compare a fresh browser sign-in, a browser refresh, an API call without a header, and two API calls with valid credentials. The provider should be reached on the browser’s login POST and on each credentialed API call, but not for a browser refresh with a valid session or an API request without credentials.

**Key points**
- Startup builds matcher-and-filter lists; each secured servlet dispatch selects its first matching list.
- Form and Basic extract credentials differently but can use the same provider.
- Browser sign-in saves a context before redirecting; Basic here authenticates only the current request.
- Missing API credentials and bad API credentials reach the challenge through different paths.

## Handle Failures in Production

### Account for Password Verification on Every Basic Call

Password verification is deliberately expensive. That cost makes guesses against stolen password hashes harder, but it also means a Basic client repeating the same valid password makes the server repeat expensive work. A failed attempt against a known account can also require password verification. In synchronous MVC, a request worker stays occupied while the check runs. With enough concurrent attempts, CPU saturates, workers accumulate, and even a cheap controller can appear slow.

```mermaid
flowchart LR
    Calls["Concurrent Basic calls"] --> Check["Password checks"]
    Check --> CPU["CPU saturation"]
    CPU --> Workers["Busy request workers"]
    Workers --> Queue["Queued requests and timeouts"]
```
1. **Concurrent Basic calls** supply credentials on each request, even when every request is for the same account.
2. **Password checks** run before the controller, so a trivial response does not spare the authentication cost.
3. **CPU saturation** occurs if those checks and the rest of the application demand more CPU than is available.
4. **Busy request workers** take longer to finish when CPU is saturated, reducing the number of workers available for new requests.
5. **Queued requests and timeouts** become visible to callers. Blindly retrying timed-out calls can increase the load that caused the timeouts.

Measure authentication latency separately from controller latency, and watch CPU and request queuing together. Set rate limits before expensive authentication work where practical. For a high-frequency integration, reconsider per-call password authentication rather than lowering the password hash cost to reach a throughput target. A successful form login pays the password verification cost at sign-in, but incurs session storage and session lookup costs on later requests.

### Keep CSRF Protection Until the Client Model Is Clear

The wrong shortcut is to disable CSRF because neither dispatch endpoint currently exposes a state-changing operation. That removes protection from the login POST and from state-changing browser endpoints you add later. It also assumes Basic is always called by a script. A browser that has cached Basic credentials can attach them to requests automatically; lack of a session cookie does not by itself remove CSRF risk.

```diff
- .csrf(csrf -> csrf.disable()) // Wrong: a route prefix does not rule out browser credentials.
+ // Keep CSRF enabled while browsers can send credentials automatically.
```

The working configuration leaves CSRF protection enabled in both chains. A script can call the read-only `GET /api/dispatch` without a token. If you later add an API write, make an explicit decision about whether browsers can call it and whether they attach credentials automatically. Do not disable a protection for the entire application just to make one new `POST` pass. Treat a missing or invalid CSRF token as a separate cause of `403 Forbidden`, not as evidence that the password is wrong.

### Read Redirects and Challenges at the First Response

A common diagnostic mistake is following all redirects before inspecting the result. If an API request accidentally selects the browser chain, the first response is the useful evidence. The final login page may look like a successful API response if you check only the last status.

```bash
# Wrong for checking the API contract: follows an unexpected redirect.
curl -i --location http://127.0.0.1:8080/api/dispatch

# Right: shows the first status and response headers.
curl -i http://127.0.0.1:8080/api/dispatch
```

Use HTTPS on every network hop that carries credentials unless the hop is otherwise protected by your deployment’s transport design. If a reverse proxy terminates HTTPS, review what the proxy forwards and what it records. Redact the entire `Authorization` header, cookies, and login form bodies from logs and traces. A Basic header is a recoverable password and a session cookie is a credential for the signed-in session.

If you run multiple application instances, decide where session state lives. If the login lands on one instance and the next request reaches another instance that cannot retrieve that session, the user can see another login prompt immediately after submitting a correct password. Basic in this example has no cross-instance session lookup, but every instance must be able to verify the same account credentials.

**Key points**
- Budget for password checks independently of controller work.
- Stateless Basic can still be exposed to CSRF when browsers attach credentials.
- Inspect the first response when a script gets HTML instead of a challenge or JSON.
- Protect credential-bearing headers, bodies, and cookies from both interception and logging.

## What Form Login and HTTP Basic Is NOT

```mermaid
flowchart TD
    Login["Authentication choice"] --> Transport["Not transport encryption"]
    Login --> Access["Not endpoint permission"]
    Login --> Retry["Not automatic action replay"]
```
1. **Authentication choice** determines how credentials enter the server and how the client responds when credentials are absent or rejected.
2. **Not transport encryption** means neither choice prevents a network observer from reading credentials carried over plain HTTP.
3. **Not endpoint permission** means proving an identity does not say which dispatch actions that identity is allowed to perform.
4. **Not automatic action replay** means signing in does not guarantee that a request body sent before login will be submitted again.

### Not a Substitute for HTTPS

Password encoding protects the stored representation used for verification. HTTPS protects credentials as they move between client and server. Those controls protect different copies. A form sends the submitted password in the request body, and Basic sends it in a recoverable header. Neither is safe over an untrusted plaintext connection, even if the user record stores only a password hash.

### Not a Permission Model

The example does not reserve `/api/dispatch` for `warehouse-job`. A Basic call with `dispatcher` and the correct password also succeeds because the API requires only an authenticated identity. Similarly, the job account can submit the browser form. Chain selection separates the protocols, not the accounts. If your requirement is “only warehouse jobs may read this endpoint,” add an authorization rule that expresses that requirement; naming the realm `warehouse-api` does not implement it.

```bash
# Prompts for the dispatcher password and still authenticates to this API.
curl -i --basic --user dispatcher http://127.0.0.1:8080/api/dispatch
```

### Not a Way to Recover an Unsubmitted Order

The saved browser request is useful when someone opens a page before signing in. Do not treat it as a durable copy of an unsafe operation, meaning an operation intended to change server state. If a dispatcher attempts to submit an order after their session expires, the application should recover the user’s intent explicitly, for example by preserving a draft and asking them to submit it after signing in. The success handler redirects to a URL; it does not promise to resubmit an arbitrary request body.

**Key points**
- A stored password hash does not protect the password in transit.
- Names, realms, and authentication schemes do not grant or restrict endpoint permissions.
- Returning to a page is different from repeating an operation.

## Putting It All Together

Start by writing down what an unsigned browser and an unsigned script should receive. For `/dispatch`, success means the dispatcher can sign in once and continue browsing. For `/api/dispatch`, success means the script can distinguish a challenge, a successful JSON response, and a rejected call without interpreting HTML. Those first-response contracts tell you where to split the chains.

```mermaid
flowchart TD
    Route["Choose the route contract"] --> Browser["Browser page"]
    Route --> Script["Script API"]
    Browser --> Form["Form login and session"]
    Script --> Basic["Basic challenge and no session-based authentication"]
    Form --> Verify["Verify first response and next request"]
    Basic --> Verify
```
1. **Choose the route contract** before selecting a login mechanism. Decide what the caller should receive when it has not authenticated.
2. **Browser page** selects **Form login and session** so the user can enter credentials and return to the intended page.
3. **Script API** selects **Basic challenge and no session-based authentication** so the client receives an explicit HTTP challenge and supplies credentials independently. This does not prevent CSRF protection from using a session when it needs to load or save a token.
4. For both paths, **Verify first response and next request**. Check the initial redirect or challenge, then check whether the follow-up works with exactly the expected credential: a browser cookie or a Basic header.

Run one more cross-boundary check in the browser you used to sign in. The same origin sends its existing session cookie on the API request, but the API must not treat that cookie as proof of identity. Run this in that browser’s developer console:

```javascript
const page = await fetch("/dispatch", { redirect: "manual" });
const api = await fetch("/api/dispatch", {
  credentials: "same-origin",
  redirect: "manual"
});

console.log(page.status); // 200 with the signed-in browser session.
console.log(api.status);  // 401 because the API does not read that session.
console.log(api.headers.get("WWW-Authenticate")); // Basic realm="warehouse-api"
```

Use a fresh browser profile or one that has never supplied Basic credentials to this origin, so cached Basic credentials cannot change the result. Then verify the inverse with `curl`: with a valid Basic header and no session cookie, the API succeeds, but `/dispatch` still redirects. Together, the checks catch the two most important configuration regressions: the API accidentally accepting a browser session, and the browser route accidentally accepting Basic credentials.

Use form login for conventional server-rendered navigation when a session fits the deployment. Use Basic selectively for controlled clients that can protect a password, tolerate verification on every call, and handle a `401` correctly. If those assumptions stop holding, revisit the authentication contract rather than making clients work around it.

**Key points**
- Choose client-visible behavior first, then configure the filters that deliver it.
- Verify both the first unauthenticated response and how the next request proves identity.
- Test the boundary in both directions: the browser cookie is not an API credential, and the Basic header is not a browser sign-in.
