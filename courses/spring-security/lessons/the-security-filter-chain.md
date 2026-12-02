# The Security Filter Chain

You build a Spring MVC service that tracks shipments. `GET /status` tells a load balancer that the service is alive, and `GET /shipments/S-1042` tells a warehouse operator where a shipment is. Both routes work on your laptop. Then a colleague opens the shipment URL without signing in and sees the same data.

You could add a credential check to the shipment controller. But the next developer would need to remember that check when adding a search route, and every controller would need to decide how to respond when credentials are missing. You want one place to answer those questions before a controller runs.

A servlet filter is a component that can inspect an HTTP request before it reaches the servlet that handles it. The filter can pass the request on or send a response itself. Spring Security uses filters to establish who is calling, a step called *authentication*, and decide whether that caller may proceed, a step called *authorization*.

After you configure those filters, the load balancer still gets `200 OK` from `/status`. An anonymous shipment request gets `401 Unauthorized`, a request for credentials, without reaching the controller. The operator supplies valid credentials and gets the shipment. The controller contains only shipment code.

**A Spring Security filter chain is an ordered set of servlet filters selected for an HTTP request to establish the caller’s identity, apply security rules, and decide whether the request may continue.**

## Security Before the Controller

In a servlet application, the server builds a chain of filters around the target servlet. A filter calls `FilterChain.doFilter` to let the next filter run. If no filters remain, that call reaches the servlet. In Spring MVC, the target servlet is normally `DispatcherServlet`, which finds a controller method for the request. A filter that sends a response without calling the next link stops the current dispatch before it reaches the target servlet. The container can still make a separate error dispatch.

Spring Security plugs into that outer chain through a single entry point. Inside it, Spring Security can select a `SecurityFilterChain`: a request matcher paired with an ordered list of security filters. A *request matcher* is a test that answers whether a request fits a condition, such as a path. The sample uses one security chain that matches every request. Inside that chain, separate rules say which requests are public.

```mermaid
flowchart TD
    R["Incoming request"] --> C["Servlet container"]
    C --> S["Spring Security entry point"]
    S --> D["Security decision"]
    D -->|Continue| M["DispatcherServlet"]
    M --> H["Controller"]
    D -->|Stop| E["Security response"]
```

1. **Incoming request** reaches the **Servlet container**, the part of the server that runs filters and servlets.
2. The **Servlet container** invokes the **Spring Security entry point** as a link in its filter chain.
3. The **Spring Security entry point** selects a security chain whose filters work toward a **Security decision**. Some filters can reject the request before the final authorization rule runs.
4. On **Continue**, the request proceeds through any remaining servlet filters to **DispatcherServlet**. It resolves the route and calls the **Controller** if there is a matching handler.
5. On **Stop**, the client receives a **Security response** instead. Neither **DispatcherServlet** nor the **Controller** handles the original request.

Keeping the decision here gives you one place to review which routes are public. It does not give the filter chain information the controller has not loaded yet. For instance, the rule “only the warehouse assigned to this shipment can view it” needs data about the shipment and the caller. Start by requiring a signed-in caller at the HTTP boundary; add resource-specific authorization where that data is available.

One distinction matters from the start: “public” is an authorization decision, not an instruction to skip security. A request permitted by an authorization rule still goes through earlier filters. That is why Spring Security can write response headers for a public page, and why a public page can still reject credentials that the client explicitly sends and that fail authentication.

**Key points**
- Servlet filters run before Spring MVC chooses a controller.
- A security filter can return a response without invoking the controller.
- A public authorization rule does not bypass the security filter chain.

## Follow One Request

Build the example with `spring-boot-starter-webmvc` and `spring-boot-starter-security`. Put the three Java files in `com.example.shipping` so the application discovers the controller and configuration in the same package.

```java
package com.example.shipping;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ShippingApplication {

    public static void main(String[] args) {
        SpringApplication.run(ShippingApplication.class, args);
    }
}
```

The controller intentionally does not read an `Authorization` header. Its job is to describe the two HTTP routes and return the sample data. The shipment response is fixed data, not a database lookup.

```java
package com.example.shipping;

import java.util.Map;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ShippingController {

    @GetMapping("/status")
    public Map<String, String> status() {
        return Map.of("status", "up");
    }

    @GetMapping("/shipments/S-1042")
    public Map<String, String> shipment() {
        return Map.of("id", "S-1042", "state", "ready");
    }
}
```

Configure one security chain. `HttpSecurity` is the builder that turns these configuration calls into an ordered filter list. `permitAll()` permits any caller at the authorization step. `authenticated()` requires an authenticated caller; it does not establish that caller’s identity itself.

HTTP Basic is a way for a client to send a username and password in the `Authorization` header. The credentials are encoded, not encrypted. Use them over plain HTTP only in this loopback demonstration. The in-memory account and its literal password are classroom data, not production account storage.

```java
package com.example.shipping;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class ShippingSecurity {

    @Bean
    SecurityFilterChain shippingChain(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(rules -> rules
                .requestMatchers("/status").permitAll() // Public inside the chain.
                .anyRequest().authenticated());
        http.httpBasic(Customizer.withDefaults());
        return http.build();
    }

    @Bean
    UserDetailsService shippingUsers() {
        return new InMemoryUserDetailsManager(User.withUsername("operator")
                .password("{noop}local-only") // Plain text for this local example only.
                .roles("OPERATOR")
                .build());
    }
}
```

`UserDetailsService` supplies account records for authentication. Here it returns the `operator` record from memory, and `{noop}` tells the password machinery to compare the supplied password without a password hash. The `OPERATOR` role is an attribute on that account; nothing in this chain checks it. Any account that successfully authenticates satisfies `authenticated()`.

Start the application and run these requests. `-i` shows the HTTP status line and headers as well as the body.

```bash
curl -i http://localhost:8080/status
curl -i http://localhost:8080/shipments/S-1042
curl -i -u operator:local-only http://localhost:8080/shipments/S-1042
curl -i -u operator:wrong http://localhost:8080/status
```

```mermaid
flowchart TD
    R["Four curl requests"] --> A["Status without credentials"]
    R --> B["Shipment without credentials"]
    R --> C["Shipment with valid credentials"]
    R --> D["Status with invalid credentials"]
    A --> E["200 from status controller"]
    B --> F["401 from Spring Security"]
    C --> G["200 from shipment controller"]
    D --> F
```

1. **Four curl requests** exercise the same chain with different paths and credentials. Each request is handled separately.
2. **Status without credentials** reaches the `permitAll()` rule and gets **200 from status controller**.
3. **Shipment without credentials** fails the `authenticated()` rule and gets **401 from Spring Security**, which tells the client it needs valid credentials.
4. **Shipment with valid credentials** passes authentication and then authorization, getting **200 from shipment controller**.
5. **Status with invalid credentials** gets **401 from Spring Security** too, but for a different reason: HTTP Basic rejects the supplied password before the public authorization rule runs.

The last request is a useful diagnostic. If a public route works in your browser but fails in a client that attaches an old password to every request, the public rule may be correct. Compare requests with and without the `Authorization` header before changing the rule.

**Key points**
- `HttpSecurity` builds a chain; `authorizeHttpRequests` configures rules inside it.
- `permitAll()` does not make invalid supplied credentials valid.
- `authenticated()` accepts any authenticated caller, regardless of role.

## Under the Hood

**At startup:** Spring calls `shippingChain` when creating the `SecurityFilterChain` bean. `http.build()` produces a `DefaultSecurityFilterChain`, which holds a `RequestMatcher` and the ordered list of `Filter` instances. Because you did not call `securityMatcher`, this chain can match any request. The `/status` matcher belongs to the authorization rules, not the chain matcher. Those rules are assembled into a `RequestMatcherDelegatingAuthorizationManager`, which tests them in declaration order and uses the first match.

Spring Security exposes a servlet filter named `springSecurityFilterChain`, implemented by `FilterChainProxy` in this application. It holds the list of configured security chains. Spring Boot registers a `DelegatingFilterProxy` with the servlet container. On requests, the delegating proxy bridges the container’s filter chain to the Spring-managed `FilterChainProxy`. This split lets the container own its filter registration while Spring owns the security configuration and its dependencies.

**At request time:** The servlet container runs the filters on the thread handling the request. `FilterChainProxy` uses an `HttpFirewall` to inspect the request and provide a wrapped request for security matching. A firewall here is a request check inside the application, not a network device. The proxy tests the configured chains in order, takes the first match, and runs that chain’s filters. It does not append filters from any later match. The builder and its filters are not recreated for each request.

The following trace shows a shipment request with valid Basic credentials. It groups several security filters under **Filters** and omits unrelated ones so you can follow the path to Spring MVC.

```mermaid
sequenceDiagram
    participant Tomcat
    participant DP as Delegate
    participant FP as Proxy
    participant SF as Filters
    participant SC as Original servlet chain
    participant MVC as DispatcherServlet
    Tomcat->>DP: Invoke servlet filter
    DP->>FP: Delegate to Spring bean
    FP->>FP: Check request and pick chain
    FP->>SF: Run selected filters
    SF->>SF: Load context and check Basic
    SF->>SF: Authorize shipment request
    SF->>SC: Resume the original chain
    SC->>MVC: Dispatch after any remaining servlet filters
    MVC-->>SC: Return after writing 200
    SC-->>SF: Return through the original chain
    SF-->>FP: Unwind filters
    FP-->>DP: Finish and clear context
    DP-->>Tomcat: Return to container
```

1. **Tomcat** calls **Delegate**, the `DelegatingFilterProxy` registered with the servlet container.
2. **Delegate** calls **Proxy**, the Spring-managed `FilterChainProxy`. The delegate does not evaluate path or credential rules.
3. **Proxy** runs the firewall check and picks the first matching security chain. In this application that is the chain from `shippingChain`.
4. **Proxy** invokes **Filters** in the selected order. Each filter decides whether to call the next one.
5. **Filters** make the security context available and check the Basic credentials. A *security context* holds the current `Authentication`, the object that represents the caller and the result of authentication.
6. **Filters** authorize the shipment request. The shipment path misses the `/status` rule and matches `anyRequest()`, whose authentication requirement is satisfied.
7. **Filters** continue the original servlet chain. When that chain reaches **MVC**, `DispatcherServlet` invokes the shipment controller.
8. **MVC** writes the `200` response with the shipment JSON, then returns up the call stack to **Filters**.
9. **Filters** unwind back to **Proxy**. A filter can put cleanup in a `finally` block so it runs whether the call to the next link returns normally or throws.
10. **Proxy** finishes its outer cleanup, including clearing the security context, and returns to **Delegate**.
11. **Delegate** returns to **Tomcat**. The request has not created a new security thread; it ran on the thread handling this dispatch.

Three points in that call stack explain most beginner surprises. First, `SecurityContextHolderFilter` makes a context available from a `SecurityContextRepository`, an interface for loading and saving contexts. It supports deferring the load until something asks for the context. `SecurityContextHolder` uses thread-local storage by default, so code on the current request thread can access the context without passing it through every method. Clearing the holder matters because a container can reuse that thread for another caller. It does not mean every form of persisted login state is deleted.

Second, `BasicAuthenticationFilter` reads the credentials from the request header. It hands an authentication request to the `AuthenticationManager` rather than comparing passwords itself. In this example, `ProviderManager` delegates to `DaoAuthenticationProvider`, which looks up the user through `UserDetailsService` and checks the password. On success, the filter makes the authenticated identity available in the security context for the rest of the request. If no Basic credentials are present, the filter moves on without authenticating the caller. A Basic header does not necessarily trigger a fresh credential check if the context already contains a non-anonymous authenticated identity for the same username. In this sample, if the filter attempts authentication and it fails, the filter invokes its `AuthenticationEntryPoint` instead of continuing to authorization. For the sample `curl` requests, that response is `401` with a `WWW-Authenticate` challenge.

Third, `AuthorizationFilter` asks the authorization manager for a decision. A rule such as `permitAll()` can grant access without retrieving an authentication object. The shipment rule needs that object. With no signed-in identity, an `AnonymousAuthenticationFilter` can supply a token representing the anonymous caller; this token does not satisfy `authenticated()`. When authorization denies access, `AuthorizationFilter` throws an access-denied exception. `ExceptionTranslationFilter`, which invoked it from earlier in the chain, catches the exception on the way back up. For an anonymous caller it starts authentication; for an authenticated caller who lacks permission it normally delegates to an access-denied handler for a `403 Forbidden` response. That is a different path to a response than the Basic filter rejecting a bad password itself.

### See It Yourself

Turn on security trace logging locally and restart. A trace log records fine-grained processing details; use it for targeted debugging rather than leaving it on for every production request.

```yaml
logging:
  level:
    org.springframework.security: TRACE
```

Repeat the shipment request without credentials, then with valid credentials. Look for chain selection and the invocation of `BasicAuthenticationFilter`, `ExceptionTranslationFilter`, and `AuthorizationFilter`. For a debugger walkthrough, set breakpoints in `FilterChainProxy.doFilter`, `BasicAuthenticationFilter.doFilterInternal`, and `AuthorizationFilter.doFilter`, then in `ShippingController.shipment`. With no credentials, you should reach authorization but not the controller. With valid credentials, the controller breakpoint confirms that the request continued into MVC.

**Key points**
- The builder assembles filter instances at startup; the proxy selects a chain at request time.
- The first matching chain wins, and the first matching authorization rule inside it wins.
- A failed credential check and a denied authorization rule can produce the same `401` by different paths.
- The security context is cleared from the request thread when processing unwinds.

## Where It Breaks in Production

The most expensive mistake to review is a rule that looks narrow but matches much more than its author intended. A *path pattern* matches a family of URLs. Suppose someone wants to expose the status page and reaches for `/**`, which matches the whole application. This standalone configuration compiles, but it would replace `ShippingSecurity` for the comparison, not run alongside it.

```java
package com.example.shipping;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class BroadAllowExample {

    @Bean
    SecurityFilterChain broadAllowChain(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(rules -> rules
                .requestMatchers("/**").permitAll() // Also matches every shipment URL.
                .requestMatchers("/shipments/**").authenticated()
                .anyRequest().denyAll());
        return http.build();
    }
}
```

The final `denyAll()` cannot repair this configuration. It tells Spring Security to deny requests that reach that rule, but the broad public rule has already decided the outcome. With the example controller, `GET /shipments/S-1042` reaches the controller without credentials. Keep this wrong-way example out of the running app’s component scan.

There are two reasonable defaults for requests that miss all earlier rules. `ShippingSecurity` uses `anyRequest().authenticated()`, so an authenticated caller passes that fallback. Use `anyRequest().denyAll()` to deny those requests until a rule explicitly covers them. The example below approves paths, not individual HTTP methods. To review a new method at an already approved path separately, match both the HTTP method and the path.

```java
package com.example.shipping;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class ExplicitRoutesExample {

    @Bean
    SecurityFilterChain explicitRoutesChain(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(rules -> rules
                .requestMatchers("/status").permitAll()
                .requestMatchers("/shipments/S-1042").authenticated()
                .anyRequest().denyAll());
        http.httpBasic(Customizer.withDefaults());
        return http.build();
    }
}
```

Use `ExplicitRoutesExample` as a replacement for the chain bean, keeping the demo user configuration. Do not register all three catch-all chains together. Another scope mistake is changing `requestMatchers("/status")` into `securityMatcher("/status")`. The former makes `/status` public *inside* the chain. The latter limits the *entire chain* to `/status`, so a shipment request is outside that chain. If no other chain matches it, none of the chain’s security filters protect it.

```mermaid
flowchart TD
    R["Shipment request without credentials"] --> C["Chain matches all requests"]
    C --> W["Wrong first rule is public"]
    C --> N["Right public rule is status only"]
    W --> A["Controller returns shipment"]
    N --> P["Shipment rule requires login"]
    P --> E["Security returns 401"]
```

1. **Shipment request without credentials** enters Spring Security. In both alternatives, **Chain matches all requests**, so the difference is in authorization rather than chain selection.
2. In the wrong configuration, **Wrong first rule is public** describes `/**`. It matches the shipment path before Spring Security even considers the intended protection.
3. The wrong configuration lets processing continue to **Controller returns shipment**, which exposes the data without a password.
4. In the corrected configuration, **Right public rule is status only** describes `/status`. It does not match the shipment path, so authorization keeps checking.
5. **Shipment rule requires login** matches `/shipments/S-1042`. An anonymous caller does not satisfy it, so **Security returns 401** and the shipment controller does not run.

Latency is the other failure mode. The example uses an in-memory user record and a plain-text demonstration password, so the cost of checking it is not representative. If every request sends a Basic header and each authentication requires a database lookup and an intentionally expensive password check, those operations can dominate request time. While a synchronous lookup waits, it occupies a request-handling thread in a typical platform-thread deployment. As traffic rises, workers can queue behind slow lookups; even a light `/status` request can wait for capacity before its public rule is considered.

Measure request latency, how long authentication takes, and which backend is saturated before changing the policy. Keep probe clients from attaching unnecessary credentials. Avoid adding more account lookups in controllers when the current identity is already available. Do not broaden `permitAll()` to treat an authentication bottleneck: a broad rule creates an access problem, and it does not stop earlier filters from checking a credential header.

**Key points**
- Put narrow rules before broad ones because the first match decides.
- A chain matcher limits where filters run; an authorization matcher limits where a rule applies.
- Choose explicitly whether a new route requires sign-in or is denied until reviewed.
- Slow credential checks can delay unrelated requests that share server capacity.

## What the Security Filter Chain Is NOT

### Not a Controller Interceptor

A Spring MVC interceptor is a hook around an MVC handler. MVC first has to receive the request and find a handler before that hook can run. A servlet security filter acts earlier, so it can reject a protected request even if the URL does not map to a controller. This ordering is why an anonymous request for an unknown path may get `401` instead of `404` under an authenticated catch-all rule.

### Not a User Directory

The chain decides which request-processing steps run. It does not tell you how users are registered, how passwords are stored, or which accounts are disabled. The configured authentication components answer those questions. Replacing the in-memory user directory with a database changes how account data is found; it does not require your shipment controller to learn how to read a password.

### Not a Substitute for Resource Permissions

A resource permission decides whether a caller may act on a particular record. The demo protects the shipment URL from anonymous callers, but it does not distinguish an operator assigned to shipment `S-1042` from one assigned to another warehouse. A successful filter-chain decision gets the request to application code; it is not proof that the caller may see whatever that code loads.

```mermaid
flowchart TD
    R["Shipment request"] --> F["Servlet security filters"]
    F -->|If Basic authentication is needed| I["Authentication components"]
    I -->|Return authenticated identity on success| F
    F -->|Allow request| M["Spring MVC controller"]
    M --> O["Resource permission check"]
    O -->|Allow record| D["Shipment data"]
```

1. **Shipment request** reaches **Servlet security filters** before Spring MVC sees it.
2. If the Basic filter needs to authenticate the request, it asks the **Authentication components** to verify the supplied credentials.
3. On success, the **Authentication components** return an authenticated identity to the **Servlet security filters** for use by the HTTP access rule.
4. Once that rule allows the request, **Servlet security filters** let it reach the **Spring MVC controller**.
5. In an application with per-shipment access, the **Spring MVC controller** calls application code that performs a **Resource permission check** for the requested record. The fixed-data sample does not implement this check.
6. The application returns **Shipment data** only if the **Resource permission check** allows that record. Passing the earlier HTTP rule is necessary, but not sufficient.

**Key points**
- MVC interceptors run later than servlet security filters.
- Authentication components verify credentials; the chain determines when those components are called.
- Access to a URL is not necessarily access to every record served there.

## Putting It All Together

When you review or debug a Spring Security configuration, ask three questions in order. **Which chain handles the request?** That tells you which filters can run. **Did any filter stop it before authorization?** A rejected Basic password is one example. **Which authorization rule matched first?** That tells you whether a request that reached the authorization step was allowed to continue.

A good local check asserts both response status and the header that makes a `401` a challenge. These shell commands use the running `ShippingSecurity` version of the app. They stop on a mismatched status and print only the challenge header for the anonymous shipment request.

```bash
set -e
base_url=http://localhost:8080

test "$(curl -sS -o /dev/null -w '%{http_code}' "$base_url/status")" = 200
test "$(curl -sS -o /dev/null -w '%{http_code}' "$base_url/shipments/S-1042")" = 401
curl -sS -D - -o /dev/null "$base_url/shipments/S-1042" |
  grep -i '^WWW-Authenticate: Basic'
test "$(curl -sS -o /dev/null -w '%{http_code}' \
  -u operator:local-only "$base_url/shipments/S-1042")" = 200
test "$(curl -sS -o /dev/null -w '%{http_code}' \
  -u operator:wrong "$base_url/status")" = 401
```

```mermaid
flowchart TD
    R["Unexpected HTTP response"] --> C["Find selected chain"]
    C -->|No match| S["Review chain scope"]
    C -->|Matched| F["Find first stopping filter"]
    F -->|Stopped early| A["Inspect why that filter stopped the request"]
    F -->|Reached authorization| P["Check first matching rule"]
    P -->|Allowed| M["Inspect MVC response"]
```

1. Start with the **Unexpected HTTP response** and reproduce it with a specific URL, method, and set of headers. Changing more than one of those at once makes the result harder to explain.
2. **Find selected chain** using the local trace. If nothing matched, **Review chain scope** before touching authorization rules: a rule cannot run in an unselected chain.
3. If a chain matched, **Find first stopping filter**. It is the first filter that sends a response or throws an exception that prevents the request from continuing.
4. If processing stopped early, **Inspect why that filter stopped the request**. If it was the Basic filter, compare requests with no credentials, known valid credentials, and known invalid credentials.
5. If processing reached authorization, **Check first matching rule** against the request and the identity. Read the list top to bottom, not from the rule you intended to apply.
6. If the rule allowed the request, **Inspect MVC response**. A controller, an unmapped route, or an application-level permission check can explain a response even when HTTP authorization passed.

The shipping service now has one explicit HTTP policy. `/status` is public, shipment data requires authentication, and wrong credentials are rejected before the controller runs. You can verify each outcome without changing controller code. That separation is the point of the filter chain: you can read and test how requests enter the application without mixing it into what each route does.

**Key points**
- Debug chain selection, filter execution, and rule selection in that order.
- Test successful access, missing credentials, and invalid credentials separately.
- Once the chain allows a request, follow the request into MVC to explain the remaining outcome.
