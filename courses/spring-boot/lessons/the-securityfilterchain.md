# The SecurityFilterChain

At 9 a.m., the inventory team puts two endpoints behind one Spring Boot application. Warehouse scanners call `/api/stock` and expect a `401 Unauthorized` when they have no credentials. Staff open `/office` in a browser and expect to be sent to a sign-in page.

The first version uses one security configuration with form login. The office works, but an unauthenticated scanner gets a redirect instead of the `401` it knows how to handle. Making `/api/stock` public stops the redirect, but now anyone can read stock levels.

Both callers need authentication: the application must establish who is making the request. Both also need authorization: the application must decide whether that identity is allowed to proceed. The difference is how each caller proves its identity and what the application sends back when that proof is missing.

The team splits the configuration into two policies. A request under `/api/**` enters a policy that uses HTTP Basic and does not keep the caller signed in between requests. Other requests enter a browser policy that supports form login. The order matters: the browser policy can handle any request, so it must not get the first look.

**A `SecurityFilterChain` pairs a request-matching rule with an ordered list of servlet filters that apply a security policy to matching requests.**

## Two Decisions, Not One

A servlet filter is a component that can inspect an HTTP request, pass it to the next component, or write a response and stop processing. Spring Security runs several filters together so that tasks such as restoring an identity, checking credentials, and enforcing permissions happen in a deliberate order.

A request matcher is a predicate: it answers yes or no for a request. In `HttpSecurity`, `securityMatcher` sets the predicate for the entire chain. `authorizeHttpRequests` defines the permission rules **inside** that chain. Its `requestMatchers` can narrow a rule to a path or HTTP method, but they cannot decide which chain handles the request.

```mermaid
flowchart TD
    Request["Incoming request"] --> Match{"Matches API chain?"}
    Match -->|Yes| Api["API authentication and permission rules"]
    Match -->|No| Browser["Browser authentication and permission rules"]
    Api --> Result["Continue or return a security response"]
    Browser --> Result
```

1. **Incoming request** reaches Spring Security before a controller handles it.
2. **Matches API chain?** tests the request against the API chain's matcher. The answer selects a policy; it does not grant access.
3. **API authentication and permission rules** run on the yes branch. They handle scanner credentials and API permissions without consulting the browser chain.
4. **Browser authentication and permission rules** run on the no branch because the second chain matches every request the API chain did not select.
5. **Continue or return a security response** is the outcome of the selected policy. For example, an authorized request continues toward the controller, while a missing API identity produces a `401`.

The chains are checked in order. The first match wins. Spring Security does not pick the most specific matcher, merge filters from two chains, or retry with another chain when the selected one denies access. For example, putting the catch-all browser chain first makes the API chain unreachable, so Spring Security rejects the configuration at startup. First-match selection applies after the configuration has passed validation.

Inside a chain, permission rules also use the first matching rule. That is a separate ordering decision. Put a specific rule for `GET /api/stock` before `anyRequest().denyAll()`, which closes off everything that earlier rules did not explicitly allow. This prevents adding a new controller from automatically making it available under a broad permission rule.

You do not need two chains for every application. If all callers use the same authentication mechanism, session behavior, and failure responses, one chain with several permission rules is usually easier to audit. Add a chain when the filters or their behavior need to differ, not merely because two paths require different roles.

**Key points**
- `securityMatcher` chooses the chain; `authorizeHttpRequests` sets permissions within it.
- The first matching chain wins, even if a later matcher is more specific.
- Use separate chains when callers need different security behavior, not just different permissions.

## Build the Scanner and Browser Policies

Start with a Spring Boot 4.2.0 Maven project using Java 25. Include these two dependencies in the project's `<dependencies>` block; Spring Boot's dependency management supplies their versions.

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

HTTP Basic sends a username and password in the `Authorization` header, encoded with Base64 rather than encrypted. Use it here to make the request boundary easy to see. Outside localhost, credentials must travel over TLS, which encrypts the connection. Form login instead accepts credentials from a browser sign-in form and uses an HTTP session, a server-side record associated with a session identifier, to recognize the browser on later requests.

A role is a named permission grouping. In Spring Security, `hasRole("SCANNER")` checks for the authority `ROLE_SCANNER` with the default role prefix. An authority is a string attached to an authenticated identity. The example defines one scanner account and one operator account so you can see the difference between proving an identity and having the right permission.

```java
package com.example.inventory;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class InventoryApplication {

    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }
}
```

```java
package com.example.inventory;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class InventoryController {

    @GetMapping("/api/stock")
    public StockLevel stock() {
        return new StockLevel("A-17", 24);
    }

    @GetMapping("/office")
    public String office() {
        return "Inventory office";
    }

    public record StockLevel(String sku, int available) {
    }
}
```

```java
package com.example.inventory;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class InventorySecurity {

    @Bean
    @Order(1)
    SecurityFilterChain scannerChain(HttpSecurity http) throws Exception {
        return http
                .securityMatcher("/api/**") // Select this chain before the fallback.
                .sessionManagement(sessions ->
                        sessions.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .requestCache(cache -> cache.disable())
                .httpBasic(Customizer.withDefaults())
                .authorizeHttpRequests(rules -> rules
                        .requestMatchers(HttpMethod.GET, "/api/stock").hasRole("SCANNER")
                        .anyRequest().denyAll())
                .build();
    }

    @Bean
    @Order(2)
    SecurityFilterChain browserChain(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(rules -> rules
                        .dispatcherTypeMatchers(jakarta.servlet.DispatcherType.ERROR).permitAll()
                        .requestMatchers("/login").permitAll()
                        .requestMatchers(HttpMethod.GET, "/office").hasRole("OPERATOR")
                        .anyRequest().denyAll())
                .formLogin(Customizer.withDefaults())
                .build();
    }

    @Bean
    UserDetailsService inventoryUsers() {
        return new InMemoryUserDetailsManager(
                User.withUsername("scanner")
                        .password("{noop}scanner-demo") // Local demo only: no password hashing.
                        .roles("SCANNER")
                        .build(),
                User.withUsername("operator")
                        .password("{noop}operator-demo")
                        .roles("OPERATOR")
                        .build());
    }
}
```

```mermaid
flowchart TD
    Request["Servlet dispatch"] --> Scan{"Scanner chain matches?"}
    Scan -->|Yes| ApiFilters["Earlier API filters"]
    ApiFilters -->|If authorization is reached| Stock{"GET /api/stock?"}
    Stock -->|Yes| Scanner["Require SCANNER"]
    Stock -->|No| ApiDeny["Deny API request"]
    Scan -->|No| BrowserFilters["Earlier browser filters"]
    BrowserFilters -->|If authorization is reached| Error{"ERROR dispatch?"}
    Error -->|Yes| Render["Permit error rendering"]
    Error -->|No| Login{"Path is /login?"}
    Login -->|Yes| Public["Permit login path"]
    Login -->|No| Office{"GET /office?"}
    Office -->|Yes| Operator["Require OPERATOR"]
    Office -->|No| WebDeny["Deny browser request"]
```

1. **Servlet dispatch** is evaluated against **Scanner chain matches?** first because `@Order(1)` has higher precedence than `@Order(2)`.
2. On yes, **Earlier API filters** can stop the dispatch, for example on invalid Basic credentials. If they continue to authorization, **GET /api/stock?** requires `SCANNER` on yes and denies access on no.
3. On no, the catch-all browser chain takes over. **Earlier browser filters** can serve the generated login page or process a login submission before authorization runs. If authorization is reached on an **ERROR dispatch?** yes branch, **Permit error rendering** lets Boot handle `/error` without a second access denial. This does not make a direct client request to `/error` public.
4. For other dispatches that reach browser authorization, **Path is /login?** permits the login path. Otherwise, **GET /office?** requires `OPERATOR` on yes and denies access on no.

`STATELESS` tells Spring Security not to create an HTTP session to maintain the scanner's security context or use an existing session to obtain it. The security context holds the current identity. `requestCache` is disabled explicitly so the API does not save a rejected request for replay after a later login. Neither setting means the servlet application as a whole is forbidden from creating sessions.

The example leaves protection against cross-site request forgery enabled in both chains. Cross-site request forgery, or CSRF, occurs when an attacker induces a browser to send an unwanted request with credentials the browser already holds. The scanner endpoint only reads data with `GET`, so the example does not need an exception to the default checks for requests that change state.

Run `mvn spring-boot:run` and compare these requests. The demo passwords are fixtures for localhost, not credentials to reuse in a deployed service.

```bash
curl -i http://localhost:8080/api/stock
curl -i -u scanner:scanner-demo http://localhost:8080/api/stock
curl -i -u operator:operator-demo http://localhost:8080/api/stock
curl -i -H 'Accept: text/html' http://localhost:8080/office
```

The first request gets `401` with a Basic challenge in the `WWW-Authenticate` header. The second gets `200` with `{"sku":"A-17","available":24}`. The third gets `403 Forbidden`: the password is valid, but the operator lacks `ROLE_SCANNER`. The fourth gets a redirect to `/login`. `curl -i` shows the initial status and headers without following the redirect. To try the full browser flow, open `/office` and sign in as `operator`.

**Key points**
- A chain restricted to `/api/**` can use HTTP Basic while the fallback uses form login.
- `STATELESS` governs Spring Security's use of sessions for the security context.
- Probe missing credentials and valid credentials with the wrong role separately.

## Under the Hood

### Startup: Build the policy once

When Spring creates the two `@Bean` instances, it supplies a separate `HttpSecurity` builder to each factory method. Under `@EnableWebSecurity`, `HttpSecurityConfiguration` provides that builder with prototype scope, meaning each lookup gets a fresh instance. In this Boot application, servlet security auto-configuration supplies the web security infrastructure. Your chain beans replace Boot's default web security policy, not the machinery that runs it.

Calls such as `httpBasic` and `authorizeHttpRequests` configure the builder; they do not process a request. `HttpSecurity.build()` initializes and applies the configuration, then produces a `DefaultSecurityFilterChain`. That object holds a `RequestMatcher` and a list of `jakarta.servlet.Filter` instances. The builder sorts those filters by Spring Security's filter order before storing them. The order in which you write `httpBasic` and `authorizeHttpRequests` is not what puts authentication before authorization.

`WebSecurityConfiguration` collects the `SecurityFilterChain` beans in order and uses `WebSecurity` to build the bean named `springSecurityFilterChain`. For this application, that bean is a `FilterChainProxy` containing the ordered chains. This is where the two kinds of ordering meet: `@Order` positions whole chains in the proxy, while `HttpSecurity` orders filters within each chain.

Boot registers a `DelegatingFilterProxy` with the servlet container. It bridges the container's filter mechanism to the Spring-managed bean of the same target name, `springSecurityFilterChain`. The servlet container calls the bridge; it does not register each Spring Security filter separately. Spring Security can therefore choose a different filter list for the next request without changing the container's registrations.

### Request time: Select, authenticate, authorize

For the scanner call, the thread handling the servlet dispatch enters the filter chain before Spring MVC resolves `/api/stock` to `InventoryController.stock()`. This is still one synchronous call stack. The filters call downstream code or return a response on that thread; selecting a chain does not start a new thread.

```mermaid
sequenceDiagram
    participant Bridge as Bridge
    participant Proxy as Chain proxy
    participant Auth as Basic auth
    participant Gate as Authz
    participant MVC as MVC
    Bridge->>Proxy: Delegate scanner request
    Note over Proxy: Check firewall then match chains
    Proxy->>Auth: Run selected chain
    Auth->>Gate: Pass authenticated request
    Gate->>MVC: Continue after role check
    MVC-->>Gate: Return after writing stock
    Gate-->>Auth: Return through filters
    Auth-->>Proxy: Return from selected chain
    Proxy-->>Bridge: Return to container chain
```

1. **Bridge**, the `DelegatingFilterProxy`, receives the scanner request from the container and calls **Chain proxy**, the `FilterChainProxy`.
2. **Chain proxy** uses an `HttpFirewall` to check and wrap the request before matching. The matcher sees the inspected request rather than an arbitrary path string passed in by application code. The proxy walks the ordered chains and takes the filter list of the first match.
3. **Chain proxy** starts the selected list. Earlier filters, omitted from the picture, establish access to the security context and apply other controls. **Basic auth**, the `BasicAuthenticationFilter`, reads the Basic header and tries to authenticate its credentials.
4. **Basic auth** puts the authenticated identity in the security context on success and continues the list toward **Authz**, the `AuthorizationFilter`. The arrow represents the continuation through intervening filters, not a direct method call between these two filters.
5. **Authz** checks the rule for `GET /api/stock` and its required authority. On success, the security filters let the original servlet chain continue to **MVC**, where `DispatcherServlet` dispatches to the stock controller.
6. **MVC** writes the response and returns toward **Authz**. Control then unwinds through the filters back toward **Basic auth**, giving filters that established request state the chance to clean it up.
7. **Basic auth** returns to **Chain proxy** through the earlier filters. **Chain proxy** finishes the security invocation and returns through **Bridge** to the container chain.

In step 3, `BasicAuthenticationFilter` calls an `AuthenticationManager`, the interface for verifying a presented identity. Here a `ProviderManager` delegates username-and-password verification to a `DaoAuthenticationProvider`. That provider loads the account through `UserDetailsService`, which this example supplies as an `InMemoryUserDetailsManager`, and checks the submitted password through a `PasswordEncoder`. The resulting `Authentication` represents the verified caller and their authorities. The `{noop}` prefix selects a no-op password encoder for this local fixture, which is why a stored value can be the demo password itself.

`SecurityContextHolder` makes the current context available to downstream code, using thread-local storage by default. Thread-local means that code running on the same thread can access the context without passing it through every method signature. `SecurityContextHolderFilter` establishes access to the context at the start of the selected chain and clears it on exit. Cleanup matters because a container can use the same thread to serve another request. The API does not restore an identity from the browser's session; it verifies the API credentials for a new request.

In step 5, `AuthorizationFilter` asks an `AuthorizationManager` to decide access. The request-matching authorization manager created by `authorizeHttpRequests` checks the configured rules in order. For a scanner request with no credentials, the Basic filter has no credentials to try. When authorization denies the anonymous caller, `ExceptionTranslationFilter`, which wraps downstream processing, invokes an `AuthenticationEntryPoint`. An entry point determines the response to an unauthenticated caller. For the shown scanner probes, the default Basic configuration uses `BasicAuthenticationEntryPoint` to send a `401` with `WWW-Authenticate`. It sends a bare `401` without that header for requests with `X-Requested-With: XMLHttpRequest`. In the browser chain, `LoginUrlAuthenticationEntryPoint` redirects to `/login`.

A request with the wrong role takes a different path. The caller already has an authenticated identity, so `ExceptionTranslationFilter` delegates the access denial to an `AccessDeniedHandler`, which normally returns `403`. Invalid Basic credentials can fail earlier still: `BasicAuthenticationFilter` can invoke the Basic entry point without reaching `AuthorizationFilter`. Status codes tell you the result, but the filter that produced the result tells you what to fix.

### See It Yourself

Temporarily add this configuration to `src/main/resources/application.yml` and restart locally.

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
    org.springframework.security.web.DefaultSecurityFilterChain: DEBUG
```

At startup, look for the matchers and filter lists. At request time, compare `/api/stock` with `/office` to see which filters are invoked. For a debugger view, set method breakpoints in `FilterChainProxy.doFilter`, `BasicAuthenticationFilter.doFilterInternal`, and `AuthorizationFilter.doFilter`. Send a valid scanner request, then one with a wrong password. Restrict the authorization breakpoint to the original `REQUEST` dispatch for `/api/stock`: a wrong password stops that dispatch before authorization, although a subsequent `ERROR` dispatch can still reach `AuthorizationFilter`. Remove the temporary log settings after the exercise; per-request tracing is noisy and can expose request details.

**Key points**
- Startup builds ordered filter lists; request time selects and executes one list.
- `DelegatingFilterProxy` connects the servlet container to the Spring-managed `FilterChainProxy`.
- Missing credentials, invalid credentials, and insufficient authority can exit at different places.
- Security context cleanup matters when servlet threads are reused.

## Production Boundaries and Failure Modes

A common configuration mistake is to put the API path only in an authorization rule. Replacing `securityMatcher("/api/**")` with `requestMatchers("/api/**")` inside the request rules leaves the API chain’s outer matcher at its catch-all default. With `@Order(1)`, that catch-all makes the later browser chain unreachable. Spring Security rejects the configuration at startup rather than serving `/office` through the API chain.

The following alternative configuration is deliberately wrong. Use it in place of `InventorySecurity`, not alongside it. Its shorter rules isolate the matching problem; it is not a replacement for the example's role policy.

```java
package com.example.inventory;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class MisScopedSecurity {

    @Bean
    @Order(1)
    SecurityFilterChain wrongApiChain(HttpSecurity http) throws Exception {
        return http
                .httpBasic(Customizer.withDefaults())
                .authorizeHttpRequests(rules -> rules
                        .requestMatchers("/api/**").authenticated() // Only limits this rule.
                        .anyRequest().denyAll())
                .build();
    }

    @Bean
    @Order(2)
    SecurityFilterChain unreachableBrowserChain(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(rules -> rules.anyRequest().authenticated())
                .formLogin(Customizer.withDefaults())
                .build();
    }
}
```

The right version is `InventorySecurity`: its first chain selects only `/api/**`, and its last chain is the catch-all with an explicit deny rule. Resist the opposite shortcut of removing the catch-all and leaving only the API chain. If no chain matches, the Spring Security filters from your configured chains do not run. A controller outside `/api/**` can then be reached without their authorization checks.

```mermaid
flowchart TD
    Start["Build security chains at startup"] --> Scope{"First chain scoped to /api/**?"}
    Scope -->|Yes| Browser["Browser fallback handles GET /office"]
    Scope -->|No, earlier chain is catch-all| Invalid["Startup fails: browser chain is unreachable"]
    Browser --> Login["Anonymous browser is redirected to /login"]
```

1. **Build security chains at startup** includes validating their matchers and order.
2. With the first chain scoped to `/api/**`, startup succeeds. At request time the API matcher declines `GET /office`, so the browser fallback handles it and redirects an anonymous browser to `/login`.
3. With the path only in an inner authorization rule, the first chain still matches every request. Validation rejects the unreachable browser chain before the application serves requests.

The selected chain must also cover the endpoints its filters handle. The default login page and login submission use `/login`. If you later restrict the browser chain to `/office/**` without giving it a matcher that covers `/login` or moving the login URLs into its scope, the browser does not reach the login filters at `/login`. Test both the protected page and the target of its redirect. The first response can look right while the next request fails.

Failure responses also differ by where a request stops. An authorization denial is not the only source of a `403`: the CSRF filter can reject a write before the role check runs. Do not disable CSRF to make that status disappear. Review whether a browser could send the application's credentials automatically before changing the policy. A stateless API can still be vulnerable if its clients include browsers that automatically attach credentials.

Under load, the cost usually lies in the work the selected filters perform rather than in choosing between these two matchers. With HTTP Basic and no persisted identity, each authenticated request needs password verification. Replacing the local fixture with a deliberately expensive password hash and a database lookup raises CPU use and can tie up request threads waiting for the data store. Measure authentication latency separately from controller latency. For frequent scanner polling, evaluate a credential design that does not verify the account password on every poll rather than weakening password hashing to pass a load test.

The browser chain has a different cost: a signed-in browser can reuse its session identity, but a deployment with multiple instances must arrange for the session to remain available when requests move between instances. If sessions are only local and there is no routing that keeps the browser on the same instance, you can get intermittent redirects to `/login` while both instances look healthy. Account for the operational cost of sessions before choosing them, not just the cost of the login page.

**Key points**
- Put the API path on `securityMatcher`; leave an explicit, deny-by-default fallback.
- Keep login endpoints inside the chain whose filters serve them.
- Diagnose a `403` by finding the rejecting filter, not by weakening a setting.
- Budget for repeated credential verification on the API and session continuity in the browser.

## What the SecurityFilterChain Is NOT

```mermaid
flowchart TD
    Chain["Selected security chain"] --> Rules["Run request security filters"]
    Rules -->|Continue| MVC["Servlet chain continues toward MVC"]
    Rules -->|Stop| Response["Security handles the dispatch"]
    MVC -->|If a controller invokes the business operation| Service["Service decides access to records"]
```

1. **Selected security chain** is the list chosen for the current servlet dispatch, not a general policy applied to every Java call.
2. **Run request security filters** covers identity handling and the configured request permission rules.
3. On **Continue**, MVC can invoke a controller if it finds a matching handler. A permitted route does not establish that the caller may access every record it can return.
4. On **Stop**, security can reject the dispatch, redirect it, or serve the generated login page without invoking a controller for that dispatch. Configure Basic challenges and login redirects in Spring Security, not MVC exception handlers.
5. **Service decides access to records** when the controller calls the business operation. A scanner allowed to call `/api/stock` may still be limited to stock belonging to its assigned warehouse.

### Not an authentication provider

The chain decides which authentication machinery gets a chance to act. It does not verify a password itself. `httpBasic` configures a filter that extracts credentials and delegates verification; the `AuthenticationProvider` supplies the verification logic. Replacing the account store need not change whether the scanner gets a challenge or the browser gets a redirect.

### Not a controller interceptor

The servlet filter chain runs before MVC selects a controller. That is why security can reject a request for a path that no controller maps: the request might never reach MVC's mapping step. A controller interceptor runs in the MVC processing path. It cannot replace the servlet security boundary for every request the container handles.

### Not object-level authorization

`hasRole("SCANNER")` can decide whether a scanner may call an endpoint. It cannot decide whether the scanner may see warehouse `W-12` unless a policy checks that warehouse against the caller's assignment. Keep rules that depend on records or business state close to the business operation so they also apply when a second route calls the same operation.

**Key points**
- `FilterChainProxy` selects a chain and invokes its filters; authentication providers verify credentials.
- A filter can reject a request before MVC sees it.
- Protect both the HTTP route and access to the records it exposes.

## Putting It All Together

Review the configuration in the same order a request experiences it. Start with the outer matcher, then check how the chain obtains an identity, then read the permission rules and failure responses. For the scanner probes in this lesson, `/api/stock` sends a Basic challenge when credentials are missing, admits a scanner with the right role, and denies an authenticated operator. `/office` redirects an unsigned browser and is available after an operator signs in.

```mermaid
flowchart TD
    Contract["Write expected status and headers"] --> Api["Probe API without credentials"]
    Api --> Roles["Probe API with both roles"]
    Roles --> Login["Probe office and login page"]
    Login --> Unknown["Probe an unlisted API path"]
    Unknown --> Review["Review the selected chain on mismatch"]
```

1. **Write expected status and headers** before running the probes. A `401` with `WWW-Authenticate` and a redirect with `Location` ask clients to do different things.
2. **Probe API without credentials** to confirm that the Basic challenge wins over the browser policy.
3. **Probe API with both roles** to distinguish a successful authentication from a successful permission check.
4. **Probe office and login page** to confirm that the redirect target is handled by the same policy that issued the redirect.
5. **Probe an unlisted API path** with valid scanner credentials to verify that the allowlist closes routes you did not grant.
6. **Review the selected chain on mismatch** before changing a permission rule. If the wrong filters ran, editing a rule in the intended chain cannot fix the response.

These two probes catch failures that a status check on `/api/stock` alone would miss:

```bash
curl -i -H 'Accept: text/html' http://localhost:8080/login
curl -i -u scanner:scanner-demo http://localhost:8080/api/unlisted
```

The login page returns `200` from Spring Security without a controller for `/login`. The unlisted API request returns `403` for the authenticated scanner rather than reaching MVC and returning `404`. That `403` shows that an explicit deny stopped the request. The rule will still deny it if someone adds a controller at that path tomorrow.

Before deploying, turn these probes into repeatable checks, replace the demo credentials, and verify the policies through the same ingress that real clients use. If you later replace Basic authentication with a different mechanism, keep the boundary checks: the right chain must still win, unlisted paths must still be closed, and a caller who lacks permission must not be mistaken for a caller who simply needs to sign in.

**Key points**
- Check chain selection before debugging authorization rules.
- Verify status codes and headers, including the target of a login redirect.
- Test unknown paths with a valid identity to prove that the policy denies by default.
